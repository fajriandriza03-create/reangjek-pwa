const crypto = require('crypto');
const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText } = require('../_lib/securityGuard');
const { logActivity } = require('../shared/activity-log');
const { isTalanganOrder, receiptApproved } = require('../shared/jastip-talangan');

/**
 * POST /api/customer/transfer-claim { orderId, amount, proofDataUrl }
 * Transfer SeaBank: WAJIB bukti + WAJIB dicek super admin (beda QRIS
 * otomatis). Bukti disimpan di koleksi privat payment_proofs_private
 * (server saja, tanpa URL publik), hash SHA-256 anti pakai ulang.
 * Status: awaiting_transfer_proof -> awaiting_transfer_verification.
 * Resto/driver tidak boleh jalan sebelum paid_verified.
 */
const MAX_PROOF_BYTES = 320 * 1024;

function toMillis(v) {
  if (!v) return null;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v;
  if (typeof v === 'string') { const t = Date.parse(v); return isNaN(t) ? null : t; }
  if (v._seconds != null) return Number(v._seconds) * 1000;
  if (v.seconds != null) return Number(v.seconds) * 1000;
  return null;
}

function parseProof(dataUrl) {
  const m = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) return null;
  let buf;
  try { buf = Buffer.from(m[2], 'base64'); } catch (e) { return null; }
  if (!buf.length || buf.length > MAX_PROOF_BYTES) return null;
  const magicOk =
    (buf[0] === 0xff && buf[1] === 0xd8) || // JPEG
    (buf[0] === 0x89 && buf[1] === 0x50) || // PNG
    (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP');
  if (!magicOk) return null;
  return { mime: 'image/' + (m[1] === 'jpg' ? 'jpeg' : m[1]), bytes: buf.length,
    hash: crypto.createHash('sha256').update(buf).digest('hex'), dataUrl: String(dataUrl) };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  const role = (authCtx.user && authCtx.user.role) || 'customer';
  if (!['customer', 'super_admin'].includes(role)) {
    return sendError(res, 'Hanya pelanggan yang bisa mengirim bukti transfer.', 403, 'FORBIDDEN');
  }
  try {
    const orderId = sanitizeText(req.body?.orderId, 80);
    const amount = Math.round(Number(req.body?.amount));
    if (!orderId) return sendError(res, 'ID pesanan wajib disertakan.', 400, 'BAD_REQUEST');
    if (!Number.isFinite(amount) || amount <= 0) return sendError(res, 'Isi nominal persis yang kamu transfer.', 400, 'BAD_REQUEST');
    const proof = parseProof(req.body?.proofDataUrl);
    if (!proof) return sendError(res, 'Bukti transfer wajib berupa foto (maks 300KB). Unggah foto bukti dulu ya.', 400, 'PROOF_REQUIRED');

    const orderRef = db.collection('orders').doc(orderId);
    const proofRef = db.collection('payment_proofs_private').doc(proof.hash);
    let outcome;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(orderRef);
      if (!snap.exists) { const e = new Error('NOT_FOUND'); e.code = 'NOT_FOUND'; throw e; }
      const order = snap.data() || {};
      if (order.customerId !== authCtx.uid) { const e = new Error('FORBIDDEN'); e.code = 'FORBIDDEN'; throw e; }
      if (order.paymentMethod !== 'transfer') { const e = new Error('NOT_TRANSFER'); e.code = 'NOT_TRANSFER'; throw e; }
      // Talangan: bukti hanya sah untuk total akhir struk disetujui.
      if (isTalanganOrder(order) && !receiptApproved(order)) { const e = new Error('NOT_AWAITING'); e.code = 'NOT_AWAITING'; throw e; }
      if (order.paymentStatus === 'awaiting_transfer_verification') { outcome = { already: true }; return; }
      if (!['awaiting_transfer_proof', 'transfer_rejected'].includes(order.paymentStatus)) {
        const e = new Error('NOT_AWAITING'); e.code = 'NOT_AWAITING'; throw e;
      }
      const exp = toMillis(order.transferExpiresAt);
      if (exp && Date.now() > exp && order.paymentStatus === 'awaiting_transfer_proof') {
        outcome = { error: 'EXPIRED' }; return;
      }
      if (amount !== Number(order.transferPayAmount || 0)) { outcome = { error: 'AMOUNT_MISMATCH' }; return; }
      const pSnap = await tx.get(proofRef);
      if (pSnap.exists) { outcome = { error: 'PROOF_REUSED' }; return; }
      tx.set(proofRef, {
        orderId, customerId: authCtx.uid, hash: proof.hash, mime: proof.mime,
        bytes: proof.bytes, dataUrl: proof.dataUrl,
        createdAt: FieldValue.serverTimestamp()
      });
      tx.update(orderRef, {
        paymentStatus: 'awaiting_transfer_verification',
        transferClaimedAmount: amount,
        transferProofHash: proof.hash,
        transferClaimedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      outcome = { already: false, orderCode: order.orderCode || '' };
    });
    if (outcome.error === 'EXPIRED') return sendError(res, 'Batas transfer 5 menit sudah lewat. Hubungi pemilik lewat CS AI, jangan transfer lagi.', 400, 'TRANSFER_EXPIRED');
    if (outcome.error === 'AMOUNT_MISMATCH') return sendError(res, 'Nominal belum cocok dengan nominal persis pesanan ini. Periksa lagi.', 400, 'AMOUNT_MISMATCH');
    if (outcome.error === 'PROOF_REUSED') return sendError(res, 'Foto bukti ini sudah pernah dipakai. Unggah bukti transfer pesanan ini.', 400, 'PROOF_REUSED');
    if (!outcome.already) {
      await logActivity(authCtx, 'payment_transfer_claimed',
        `Bukti transfer order ${outcome.orderCode || orderId} dikirim, menunggu cek admin.`,
        { targetType: 'order', targetId: orderId, metadata: { orderCode: outcome.orderCode } });
    }
    return sendSuccess(res, { paymentStatus: 'awaiting_transfer_verification', already: outcome.already },
      'Bukti terkirim. Menunggu dicek admin, pesanan jalan setelah disetujui.');
  } catch (err) {
    if (err.code === 'NOT_FOUND') return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
    if (err.code === 'FORBIDDEN') return sendError(res, 'Akses ditolak. Bukan pesanan Anda.', 403, 'FORBIDDEN');
    if (err.code === 'NOT_TRANSFER' || err.code === 'NOT_AWAITING') return sendError(res, 'Pesanan ini tidak menunggu bukti transfer.', 400, err.code);
    return sendError(res, 'Gagal mengirim bukti. Coba lagi.', 500, 'TRANSFER_CLAIM_ERROR');
  }
};
module.exports.parseProof = parseProof;
module.exports.MAX_PROOF_BYTES = MAX_PROOF_BYTES;
