const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText,
  sanitizeNumber
} = require('../_lib/responseHelper');
const { logActivity, rupiah } = require('../shared/activity-log');

/**
 * Input Biaya Tambahan Resmi (Parkir / Tol / Tunggu) oleh Driver Sebelum Selesai
 * POST /api/driver/extra-fee
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return methodNotAllowed(res, ['POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['driver', 'super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'drv_extrafee', maxRequests: 30, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  const body = req.body || {};
  const orderId = sanitizeText(body.orderId || '', 80);
  const extraFee = sanitizeNumber(body.extraFee, 0, 0, 200000);
  const extraFeeNote = sanitizeText(body.extraFeeNote || 'Biaya parkir/tol resmi', 120);

  if (!orderId) {
    return sendError(res, 'Order ID wajib disertakan.', 400, 'MISSING_ORDER_ID');
  }

  const orderRef = db.collection('orders').doc(orderId);
  const snap = await orderRef.get();
  if (!snap.exists) {
    return sendError(res, 'Pesanan tidak ditemukan.', 404, 'ORDER_NOT_FOUND');
  }

  const order = snap.data();
  if (order.driverUid !== authCtx.uid && authCtx.user.role !== 'super_admin') {
    return sendError(res, 'Anda tidak berhak mengubah biaya pada pesanan ini.', 403, 'FORBIDDEN_ORDER');
  }

  if (['COMPLETED', 'CANCELLED'].includes(order.orderStatus)) {
    return sendError(res, 'Tidak dapat menambah biaya pada pesanan yang sudah selesai/batal.', 400, 'ORDER_CLOSED');
  }

  await orderRef.update({
    extraFee,
    extraFeeNote,
    updatedAt: FieldValue.serverTimestamp()
  });

  await logActivity(authCtx, 'extra_fee_added',
    `Menambah biaya tambahan ${rupiah(extraFee)} pada order ${order.orderCode || orderId}.`,
    { targetType: 'order', targetId: orderId, metadata: { amount: extraFee } });
  return sendSuccess(
    res,
    {
      orderId,
      extraFee,
      extraFeeNote,
      grandTotal: Number(order.totalAmount || 0) + extraFee
    },
    `Biaya tambahan ${extraFeeNote} (Rp ${extraFee.toLocaleString('id-ID')}) berhasil ditambahkan.`
  );
};
