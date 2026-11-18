const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText } = require('../_lib/securityGuard');

module.exports = async function handler(req, res) {
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  const { uid } = authCtx;

  try {
    if (req.method === 'GET') {
      const orderId = sanitizeText(req.query?.orderId, 60);
      if (orderId) {
        const snap = await db.collection('orders').doc(orderId).get();
        if (!snap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
        const data = snap.data();
        if (data.customerId !== uid) {
          return sendError(res, 'Akses ditolak. Bukan pesanan Anda.', 403, 'FORBIDDEN');
        }
        return sendSuccess(res, { order: { id: snap.id, ...data } });
      }

      const snap = await db.collection('orders')
        .where('customerId', '==', uid)
        .limit(40)
        .get();

      const orders = snap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));

      return sendSuccess(res, { orders });
    }

    if (req.method === 'POST') {
      const { action, orderId, reason, rating, review } = req.body || {};
      const cleanOrderId = sanitizeText(orderId, 60);
      if (!cleanOrderId) return sendError(res, 'ID pesanan wajib diisi.', 400, 'BAD_REQUEST');

      const orderRef = db.collection('orders').doc(cleanOrderId);
      const snap = await orderRef.get();
      if (!snap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
      const data = snap.data();

      if (data.customerId !== uid) {
        return sendError(res, 'Akses ditolak. Bukan pesanan Anda.', 403, 'FORBIDDEN');
      }

      if (action === 'cancel_order') {
        const cancellable = ['searching_driver', 'driver_assigned'];
        if (!cancellable.includes(data.status)) {
          return sendError(res, 'Pesanan sudah dalam proses pengantaran/belanja dan tidak dapat dibatalkan.', 400, 'CANNOT_CANCEL');
        }
        await orderRef.update({
          status: 'cancelled',
          cancelReason: sanitizeText(reason || 'Dibatalkan oleh pelanggan', 200),
          cancelledBy: 'customer',
          updatedAt: FieldValue.serverTimestamp()
        });
        return sendSuccess(res, { cancelled: true });
      }

      if (action === 'rate_driver') {
        if (data.status !== 'completed') {
          return sendError(res, 'Penilaian hanya dapat diberikan setelah perjalanan selesai.', 400, 'NOT_COMPLETED');
        }
        const stars = Math.max(1, Math.min(5, Number(rating || 5)));
        await orderRef.update({
          customerRating: stars,
          customerReview: sanitizeText(review, 300),
          ratedAt: FieldValue.serverTimestamp()
        });
        return sendSuccess(res, { rated: true, stars });
      }

      return sendError(res, 'Aksi tidak dikenali.', 400, 'UNKNOWN_ACTION');
    }

    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  } catch (err) {
    return sendError(res, err.message || 'Gagal memuat pesanan.', 500, 'SERVER_ERROR');
  }
};
