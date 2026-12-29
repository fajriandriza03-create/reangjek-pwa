const crypto = require('crypto');
const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText } = require('../_lib/securityGuard');
const { logActivity } = require('../shared/activity-log');
const { canonicalStatusOf } = require('../shared/order-status');

/**
 * POST /api/customer/payment-proof { orderId, proofDataUrl }
 * (field lama proofPhotoUrl juga diterima sebagai nama input saja.)
 *
 * Jalur bukti lama yang dulu menulis foto utuh ke orders.paymentProofUrl
 * dan memaksa paymentStatus='proof_uploaded' untuk order apa pun sudah
 * DITUTUP. Sekarang endpoint ini hanya menempelkan bukti ke koleksi
 * privat payment_proofs_private (hanya super admin yang membuka) dan:
 * - hanya pemilik order, peran customer/super_admin;
 * - hanya order yang memang sedang menunggu pembayaran QRIS/transfer;
 * - order lunas/selesai/batal/ditolak TIDAK bisa ditimpa jadi menunggu
 *   verifikasi lagi;
 * - status pembayaran tidak diubah di sini — pelunasan tetap lewat
 *   qris-claim (otomatis nominal persis) atau transfer-claim +
 *   persetujuan super admin, sesuai keputusan Yuti;
 * - field lama paymentProofUrl di dokumen order dihapus, bukti tidak
 *   pernah disimpan/dikembalikan sebagai URL di dokumen order.
 */
const MAX_PROOF_BYTES = 320 * 1024;
const AWAITING_PAYMENT_STATUSES = [
  'awaiting_qris_verification',
  'awaiting_transfer_proof'
];

function parseProof(dataUrl) {
  const m = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/
    .exec(String(dataUrl || ''));
  if (!m) return null;
  let buf;
  try { buf = Buffer.from(m[2], 'base64'); } catch (e) { return null; }
  if (!buf.length || buf.length > MAX_PROOF_BYTES) return null;
  const magicOk =
    (buf[0] === 0xff && buf[1] === 0xd8) || // JPEG
    (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) || // PNG
    (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP');
  if (!magicOk) return null;
  return {
    mime: 'image/' + (m[1] === 'jpg' ? 'jpeg' : m[1]),
    bytes: buf.length,
    hash: crypto.createHash('sha256').update(buf).digest('hex'),
    dataUrl: String(dataUrl)
  };
}

/** Murni: bolehkah bukti ditempel ke order ini? */
function proofUploadAllowed(order) {
  const o = order || {};
  const status = canonicalStatusOf(o);
  if (status === 'cancelled' || status === 'completed') return false;
  return AWAITING_PAYMENT_STATUSES.includes(o.paymentStatus);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  }
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  const role = (authCtx.user && authCtx.user.role) || 'customer';
  if (!['customer', 'super_admin'].includes(role)) {
    return sendError(res, 'Hanya pelanggan yang bisa mengunggah bukti pembayaran.', 403, 'FORBIDDEN');
  }
  if (!checkRateLimit(req, res, {
    prefix: 'customer_payment_proof', maxRequests: 10, windowMs: 60000, uid: authCtx.uid
  })) return;

  try {
    const orderId = sanitizeText(req.body?.orderId, 80);
    if (!orderId) return sendError(res, 'ID pesanan wajib disertakan.', 400, 'BAD_REQUEST');
    const proof = parseProof(req.body?.proofDataUrl || req.body?.proofPhotoUrl);
    if (!proof) {
      return sendError(res, 'Bukti pembayaran wajib berupa foto JPG/PNG/WEBP (maks 300KB).', 400, 'INVALID_IMAGE');
    }

    const orderRef = db.collection('orders').doc(orderId);
    const proofRef = db.collection('payment_proofs_private').doc(proof.hash);
    let outcome;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(orderRef);
      if (!snap.exists) { const e = new Error('NOT_FOUND'); e.code = 'NOT_FOUND'; throw e; }
      const order = snap.data() || {};
      if (order.customerId !== authCtx.uid) {
        const e = new Error('FORBIDDEN'); e.code = 'FORBIDDEN'; throw e;
      }
      if (!proofUploadAllowed(order)) {
        const e = new Error('NOT_AWAITING'); e.code = 'NOT_AWAITING';
        e.currentStatus = order.paymentStatus || ''; throw e;
      }
      const pSnap = await tx.get(proofRef);
      if (pSnap.exists) {
        const prev = pSnap.data() || {};
        if (prev.orderId !== orderId || prev.customerId !== authCtx.uid) {
          outcome = { error: 'PROOF_REUSED' };
          return;
        }
        outcome = { already: true, orderCode: order.orderCode || '' };
        return; // bukti yang sama untuk order yang sama: idempoten
      }
      const kind = order.paymentMethod === 'transfer' ? 'transfer' : 'qris';
      tx.set(proofRef, {
        orderId, customerId: authCtx.uid, hash: proof.hash, mime: proof.mime,
        bytes: proof.bytes, dataUrl: proof.dataUrl, kind,
        createdAt: FieldValue.serverTimestamp()
      });
      tx.update(orderRef, {
        paymentProofHash: proof.hash,
        ...(kind === 'transfer'
          ? { transferProofHash: proof.hash }
          : { qrisProofHash: proof.hash }),
        // Bukti lama di dokumen order dibuang; jalur privat yang sah.
        paymentProofUrl: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp()
      });
      outcome = { already: false, orderCode: order.orderCode || '' };
    });

    if (outcome.error === 'PROOF_REUSED') {
      return sendError(res, 'Foto bukti ini sudah pernah dipakai untuk pesanan lain. Unggah bukti pembayaran pesanan ini.', 400, 'PROOF_REUSED');
    }
    if (!outcome.already) {
      await logActivity(authCtx, 'payment_proof_uploaded',
        `Mengunggah bukti pembayaran untuk order ${outcome.orderCode || orderId}.`,
        { targetType: 'order', targetId: orderId, metadata: { orderCode: outcome.orderCode } });
    }
    return sendSuccess(res, { uploaded: true, already: outcome.already });
  } catch (err) {
    if (err.code === 'NOT_FOUND') return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
    if (err.code === 'FORBIDDEN') return sendError(res, 'Akses ditolak. Bukan pesanan Anda.', 403, 'FORBIDDEN');
    if (err.code === 'NOT_AWAITING') {
      return sendError(res, 'Pesanan ini tidak sedang menunggu bukti pembayaran.', 409, 'NOT_AWAITING');
    }
    console.error('[customer/payment-proof]', err && err.message);
    return sendError(res, 'Gagal mengunggah bukti pembayaran. Coba lagi.', 500, 'UPLOAD_ERROR');
  }
};
module.exports.parseProof = parseProof;
module.exports.proofUploadAllowed = proofUploadAllowed;
module.exports.MAX_PROOF_BYTES = MAX_PROOF_BYTES;
