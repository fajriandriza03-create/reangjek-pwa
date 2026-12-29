const crypto = require('crypto');
const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText } = require('../_lib/securityGuard');
const { logActivity } = require('../shared/activity-log');
const { isTalanganOrder, receiptApproved } = require('../shared/jastip-talangan');
const { canonicalStatusOf } = require('../shared/order-status');

/**
 * POST /api/customer/transfer-claim { orderId, amount, proofDataUrl, idempotencyKey }
 * Transfer SeaBank: WAJIB bukti + WAJIB dicek super admin (beda QRIS
 * otomatis). Bukti disimpan di koleksi privat payment_proofs_private
 * (server saja, tanpa URL publik), hash anti pakai ulang antar order.
 * Status: awaiting_transfer_proof -> awaiting_transfer_verification.
 * Resto/driver tidak boleh jalan sebelum paid_verified.
 *
 * Pengaman: order batal/ditolak ditolak; batas waktu kode ditegakkan
 * juga sesudah penolakan admin (admin/qris-verify memberi jendela
 * unggah ulang 5 menit sejak penolakan, nominal sama karena reservasi
 * nominal terkarantina 24 jam); percobaan nominal salah/kedaluwarsa/
 * bukti pakai ulang dihitung, maks 3x lalu terkunci untuk dicek manual;
 * replay sesudah bukti terkirim/lunas aman tanpa menimpa bukti yang
 * sedang dicek admin.
 */
const MAX_CLAIMS = 3;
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
  if (!checkRateLimit(req, res, {
    prefix: 'customer_transfer_claim', maxRequests: 15, windowMs: 60000, uid: authCtx.uid
  })) return;
  try {
    const orderId = sanitizeText(req.body?.orderId, 80);
    const amount = Math.round(Number(req.body?.amount));
    const idemKey = sanitizeText(req.body?.idempotencyKey, 80);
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
      if (canonicalStatusOf(order) === 'cancelled') {
        const e = new Error('ORDER_CLOSED'); e.code = 'ORDER_CLOSED'; throw e;
      }
      if (order.paymentMethod !== 'transfer') { const e = new Error('NOT_TRANSFER'); e.code = 'NOT_TRANSFER'; throw e; }
      // Talangan: bukti hanya sah untuk total akhir struk disetujui.
      if (isTalanganOrder(order) && !receiptApproved(order)) { const e = new Error('NOT_AWAITING'); e.code = 'NOT_AWAITING'; throw e; }
      if (order.paymentStatus === 'paid_verified') {
        outcome = { already: true, paymentStatus: 'paid_verified' };
        return;
      }
      if (order.paymentStatus === 'awaiting_transfer_verification') {
        // Replay aman; bukti yang sedang dicek admin tidak ditimpa.
        outcome = { already: true, paymentStatus: 'awaiting_transfer_verification' };
        return;
      }
      if (!['awaiting_transfer_proof', 'transfer_rejected'].includes(order.paymentStatus)) {
        const e = new Error('NOT_AWAITING'); e.code = 'NOT_AWAITING'; throw e;
      }
      const attempts = Number(order.transferClaimAttempts || 0);
      if (attempts >= MAX_CLAIMS) { const e = new Error('CLAIM_LIMIT'); e.code = 'CLAIM_LIMIT'; throw e; }
      const failAttempt = (error) => {
        tx.update(orderRef, {
          transferClaimAttempts: attempts + 1,
          transferClaimLocked: attempts + 1 >= MAX_CLAIMS,
          transferAnomaly: attempts + 1 >= MAX_CLAIMS,
          updatedAt: FieldValue.serverTimestamp()
        });
        outcome = { error, remaining: MAX_CLAIMS - attempts - 1 };
      };

      // Batas waktu berlaku untuk semua status menunggu, termasuk
      // sesudah ditolak admin (jendelanya diperpanjang saat penolakan).
      const exp = toMillis(order.transferExpiresAt);
      if (!exp || Date.now() > exp) { failAttempt('EXPIRED'); return; }
      if (amount !== Number(order.transferPayAmount || 0)) { failAttempt('AMOUNT_MISMATCH'); return; }

      const pSnap = await tx.get(proofRef);
      if (pSnap.exists) {
        const prev = pSnap.data() || {};
        if (prev.orderId !== orderId || prev.customerId !== authCtx.uid) {
          failAttempt('PROOF_REUSED');
          return;
        }
      } else {
        tx.set(proofRef, {
          orderId, customerId: authCtx.uid, hash: proof.hash, mime: proof.mime,
          bytes: proof.bytes, dataUrl: proof.dataUrl, kind: 'transfer',
          createdAt: FieldValue.serverTimestamp()
        });
      }
      tx.update(orderRef, {
        paymentStatus: 'awaiting_transfer_verification',
        transferClaimedAmount: amount,
        transferProofHash: proof.hash,
        transferClaimKey: idemKey || order.transferClaimKey || '',
        transferClaimedAt: FieldValue.serverTimestamp(),
        paymentProofUrl: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp()
      });
      outcome = { already: false, paymentStatus: 'awaiting_transfer_verification', orderCode: order.orderCode || '' };
    });
    if (outcome.error === 'EXPIRED') return sendError(res, 'Batas transfer 5 menit sudah lewat. Hubungi pemilik lewat CS AI, jangan transfer lagi.', 400, 'TRANSFER_EXPIRED');
    if (outcome.error === 'AMOUNT_MISMATCH') return sendError(res, `Nominal belum cocok dengan nominal persis pesanan ini. Periksa lagi. Sisa percobaan: ${outcome.remaining}.`, 400, 'AMOUNT_MISMATCH');
    if (outcome.error === 'PROOF_REUSED') return sendError(res, 'Foto bukti ini sudah pernah dipakai untuk pesanan lain. Unggah bukti transfer pesanan ini.', 400, 'PROOF_REUSED');
    if (!outcome.already) {
      await logActivity(authCtx, 'payment_transfer_claimed',
        `Bukti transfer order ${outcome.orderCode || orderId} dikirim, menunggu cek admin.`,
        { targetType: 'order', targetId: orderId, metadata: { orderCode: outcome.orderCode } });
    }
    return sendSuccess(res, { paymentStatus: outcome.paymentStatus, already: outcome.already },
      outcome.paymentStatus === 'paid_verified'
        ? 'Pembayaran ini sudah lunas.'
        : 'Bukti terkirim. Menunggu dicek admin, pesanan jalan setelah disetujui.');
  } catch (err) {
    if (err.code === 'NOT_FOUND') return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
    if (err.code === 'FORBIDDEN') return sendError(res, 'Akses ditolak. Bukan pesanan Anda.', 403, 'FORBIDDEN');
    if (err.code === 'ORDER_CLOSED') return sendError(res, 'Pesanan ini sudah batal/ditolak, bukti transfer tidak bisa diproses. Hubungi pemilik lewat CS AI bila uang sudah terlanjur terkirim.', 409, 'ORDER_CLOSED');
    if (err.code === 'CLAIM_LIMIT') return sendError(res, 'Percobaan bukti transfer sudah 3 kali. Hubungi pemilik lewat CS AI supaya dicek manual.', 429, 'CLAIM_LIMIT');
    if (err.code === 'NOT_TRANSFER' || err.code === 'NOT_AWAITING') return sendError(res, 'Pesanan ini tidak menunggu bukti transfer.', 400, err.code);
    console.error('[customer/transfer-claim]', err && err.message);
    return sendError(res, 'Gagal mengirim bukti. Coba lagi.', 500, 'TRANSFER_CLAIM_ERROR');
  }
};
module.exports.parseProof = parseProof;
module.exports.MAX_PROOF_BYTES = MAX_PROOF_BYTES;
module.exports.MAX_CLAIMS = MAX_CLAIMS;
