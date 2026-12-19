const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText, validateSafeImageDataUrl } = require('../_lib/securityGuard');
const { logActivity } = require('../shared/activity-log');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  const { uid } = authCtx;

  try {
    const orderId = sanitizeText(req.body?.orderId, 60);
    if (!orderId) return sendError(res, 'ID pesanan wajib disertakan.', 400, 'BAD_REQUEST');

    const imgCheck = validateSafeImageDataUrl(req.body?.proofPhotoUrl, 950000);
    if (!imgCheck.valid) {
      return sendError(res, imgCheck.error, 400, 'INVALID_IMAGE');
    }

    const orderRef = db.collection('orders').doc(orderId);
    const snap = await orderRef.get();
    if (!snap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
    if (snap.data().customerId !== uid) {
      return sendError(res, 'Akses ditolak. Bukan pesanan Anda.', 403, 'FORBIDDEN');
    }

    await orderRef.update({
      paymentMethod: 'qris',
      paymentStatus: 'proof_uploaded',
      paymentProofUrl: imgCheck.cleanDataUrl,
      updatedAt: FieldValue.serverTimestamp()
    });

    await logActivity(authCtx, 'payment_proof_uploaded',
      `Mengunggah bukti pembayaran untuk order ${snap.data().orderCode || orderId}.`,
      { targetType: 'order', targetId: orderId, metadata: { orderCode: snap.data().orderCode || '' } });
    return sendSuccess(res, { uploaded: true });
  } catch (err) {
    return sendError(res, err.message || 'Gagal mengunggah bukti pembayaran.', 500, 'UPLOAD_ERROR');
  }
};
