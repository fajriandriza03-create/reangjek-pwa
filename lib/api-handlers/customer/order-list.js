const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { fuzzDriverCoord } = require('../_lib/geoIndramayu');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText,
  sanitizeNumber
} = require('../_lib/responseHelper');

/**
 * Pelacakan Live Order, Riwayat Transaksi, Pembatalan, & Rating Pelanggan
 * GET  /api/customer/order-list?orderId=xxx -> Detail 1 order + lokasi live driver
 * GET  /api/customer/order-list             -> Semua pesanan aktif & riwayat customer
 * POST /api/customer/order-list             -> action='CANCEL' atau action='RATE'
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['customer', 'super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'cust_order_list', maxRequests: 80, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  if (req.method === 'GET') {
    const orderId = sanitizeText(req.query.orderId || '', 80);

    // Detail 1 order beserta posisi GPS driver real-time
    if (orderId) {
      const snap = await db.collection('orders').doc(orderId).get();
      if (!snap.exists) {
        return sendError(res, 'Pesanan tidak ditemukan.', 404, 'ORDER_NOT_FOUND');
      }

      const order = { orderId: snap.id, ...snap.data() };
      if (order.customerUid !== authCtx.uid && authCtx.user.role !== 'super_admin') {
        return sendError(res, 'Akses ditolak untuk pesanan ini.', 403, 'FORBIDDEN_ORDER');
      }

      let driverLocation = null;
      if (order.driverUid) {
        const drvSnap = await db.collection('driver_profiles').doc(order.driverUid).get();
        if (drvSnap.exists) {
          const d = drvSnap.data();
          const isAcceptedOrBeyond = ['ACCEPTED', 'PICKED_UP', 'ON_THE_WAY', 'COMPLETED'].includes(order.orderStatus);
          driverLocation = isAcceptedOrBeyond
            ? { lat: d.lat, lng: d.lng }
            : fuzzDriverCoord(d.lat, d.lng);
        }
      }

      const settingsSnap = await db.collection('system_settings').doc('master').get();
      const master = settingsSnap.exists ? settingsSnap.data() : {};

      return sendSuccess(res, {
        order,
        driverLocation,
        paymentConfig: {
          qrisImageUrl: master.qrisImageUrl || '',
          qrisMerchantName: master.qrisMerchantName || 'REANGJEK INDRAMAYU',
          bankAccounts: (master.bankAccounts || []).filter((b) => b.isActive)
        }
      });
    }

    // Daftar semua pesanan milik pelanggan
    const listSnap = await db.collection('orders')
      .where('customerUid', '==', authCtx.uid)
      .limit(50)
      .get();

    const orders = listSnap.docs
      .map((d) => ({ orderId: d.id, ...d.data() }))
      .sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));

    return sendSuccess(res, { orders });
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const action = body.action;
    const orderId = sanitizeText(body.orderId || '', 80);

    if (!orderId) {
      return sendError(res, 'Order ID wajib diisi.', 400, 'MISSING_ORDER_ID');
    }

    const orderRef = db.collection('orders').doc(orderId);
    const snap = await orderRef.get();
    if (!snap.exists) {
      return sendError(res, 'Pesanan tidak ditemukan.', 404, 'ORDER_NOT_FOUND');
    }

    const order = snap.data();
    if (order.customerUid !== authCtx.uid) {
      return sendError(res, 'Anda tidak berhak mengubah pesanan ini.', 403, 'FORBIDDEN_ORDER');
    }

    if (action === 'CANCEL') {
      const cancellableStatuses = ['AWAITING_PAYMENT', 'WAITING_RESTO', 'SEARCHING_DRIVER'];
      if (!cancellableStatuses.includes(order.orderStatus)) {
        return sendError(
          res,
          'Pesanan sudah diterima mitra sehingga tidak dapat dibatalkan langsung. Hubungi Admin Operasional jika darurat.',
          400,
          'CANNOT_CANCEL_ACTIVE'
        );
      }

      await orderRef.update({
        orderStatus: 'CANCELLED',
        cancelReason: sanitizeText(body.reason || 'Dibatalkan oleh pelanggan', 150),
        cancelledBy: authCtx.uid,
        updatedAt: FieldValue.serverTimestamp()
      });

      return sendSuccess(res, { orderId }, 'Pesanan berhasil dibatalkan.');
    }

    if (action === 'RATE') {
      if (order.orderStatus !== 'COMPLETED') {
        return sendError(res, 'Penilaian hanya bisa diberikan setelah perjalanan/pesanan selesai.', 400, 'ORDER_NOT_COMPLETED');
      }
      if (order.customerRated) {
        return sendError(res, 'Anda sudah memberikan penilaian untuk pesanan ini.', 400, 'ALREADY_RATED');
      }

      const stars = sanitizeNumber(body.stars, 5, 1, 5);
      const review = sanitizeText(body.review || '', 250);

      await orderRef.update({
        customerRated: true,
        ratingStars: stars,
        ratingReview: review,
        updatedAt: FieldValue.serverTimestamp()
      });

      // Tambah poin loyalitas ReangRewards (+10 poin per transaksi selesai)
      await db.collection('users').doc(authCtx.uid).update({
        rewardPoints: FieldValue.increment(10)
      });

      return sendSuccess(res, { orderId, stars }, 'Terima kasih! Anda mendapat +10 poin ReangRewards.');
    }

    return sendError(res, 'Aksi pesanan tidak dikenali.', 400, 'INVALID_ACTION');
  }
};
