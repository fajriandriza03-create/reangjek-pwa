const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText,
  getClientIp
} = require('../_lib/responseHelper');

/**
 * Pemantauan Operasional Indramayu, Live Driver GPS, Alert SOS, & Intervensi Order
 * GET  /api/admin-ops/live-dispatch -> KPI harian, sebaran driver online, order berjalan, & tiket SOS
 * POST /api/admin-ops/live-dispatch -> Assign manual driver, batalkan order bermasalah, atau selesaikan SOS
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['admin_ops', 'super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'ops_dispatch', maxRequests: 60, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  if (req.method === 'GET') {
    const [driversSnap, ordersSnap, sosSnap] = await Promise.all([
      db.collection('driver_profiles').where('isOnline', '==', true).limit(150).get(),
      db.collection('orders').orderBy('createdAt', 'desc').limit(120).get(),
      db.collection('sos_alerts').where('status', '==', 'OPEN').limit(30).get()
    ]);

    const onlineDrivers = driversSnap.docs.map((d) => ({ uid: d.id, ...d.data() }));
    const allRecentOrders = ordersSnap.docs.map((d) => ({ orderId: d.id, ...d.data() }));
    const activeSos = sosSnap.docs.map((d) => ({ sosId: d.id, ...d.data() }));

    const activeStatuses = [
      'AWAITING_PAYMENT',
      'WAITING_RESTO',
      'PREPARING',
      'SEARCHING_DRIVER',
      'ACCEPTED',
      'PICKED_UP',
      'ON_THE_WAY'
    ];

    const activeOrders = allRecentOrders.filter((o) => activeStatuses.includes(o.orderStatus));
    const completedCount = allRecentOrders.filter((o) => o.orderStatus === 'COMPLETED').length;
    const pendingVerifyCount = allRecentOrders.filter((o) => o.paymentStatus === 'PENDING_VERIFY').length;

    return sendSuccess(res, {
      kpi: {
        onlineDriversCount: onlineDrivers.length,
        activeOrdersCount: activeOrders.length,
        completedCount,
        pendingVerifyCount,
        openSosCount: activeSos.length
      },
      onlineDrivers,
      activeOrders,
      activeSos
    });
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const action = body.action;
    const ip = getClientIp(req);

    // Assign Manual Driver ke Order yang masih mencari driver
    if (action === 'ASSIGN_DRIVER') {
      const orderId = sanitizeText(body.orderId || '', 80);
      const driverUid = sanitizeText(body.driverUid || '', 80);

      if (!orderId || !driverUid) {
        return sendError(res, 'Order ID dan UID Driver wajib diisi.', 400, 'MISSING_PARAMS');
      }

      const [orderSnap, drvSnap, drvUserSnap] = await Promise.all([
        db.collection('orders').doc(orderId).get(),
        db.collection('driver_profiles').doc(driverUid).get(),
        db.collection('users').doc(driverUid).get()
      ]);

      if (!orderSnap.exists) return sendError(res, 'Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND');
      if (!drvSnap.exists || !drvUserSnap.exists) {
        return sendError(res, 'Profil Driver tidak ditemukan.', 404, 'DRIVER_NOT_FOUND');
      }

      const drvUser = drvUserSnap.data();
      const drvProfile = drvSnap.data();

      await orderSnap.ref.update({
        driverUid,
        driverSnapshot: {
          name: drvUser.name || 'Mitra Driver',
          plateNumber: drvProfile.plateNumber || '-',
          vehicleType: drvProfile.vehicleType || 'MOTOR'
        },
        orderStatus: 'ACCEPTED',
        assignedByOps: authCtx.uid,
        updatedAt: FieldValue.serverTimestamp()
      });

      await db.collection('audit_logs').add({
        actorUid: authCtx.uid,
        action: 'MANUAL_ASSIGN_DRIVER',
        target: `Order #${orderId} -> Driver ${drvUser.name} (${driverUid})`,
        ip,
        timestamp: FieldValue.serverTimestamp()
      });

      return sendSuccess(res, { orderId, driverUid }, 'Driver berhasil ditugaskan secara manual.');
    }

    // Batalkan Order Darurat / Kendala Lapangan
    if (action === 'CANCEL_ORDER') {
      const orderId = sanitizeText(body.orderId || '', 80);
      const reason = sanitizeText(body.reason || 'Dibatalkan oleh Admin Operasional Indramayu', 200);

      if (!orderId) return sendError(res, 'Order ID wajib diisi.', 400, 'MISSING_ORDER_ID');

      await db.collection('orders').doc(orderId).update({
        orderStatus: 'CANCELLED',
        cancelReason: reason,
        cancelledBy: authCtx.uid,
        updatedAt: FieldValue.serverTimestamp()
      });

      await db.collection('audit_logs').add({
        actorUid: authCtx.uid,
        action: 'OPS_CANCEL_ORDER',
        target: `Order #${orderId} (${reason})`,
        ip,
        timestamp: FieldValue.serverTimestamp()
      });

      return sendSuccess(res, { orderId }, 'Pesanan berhasil dibatalkan oleh Admin Operasional.');
    }

    // Tangani & Tutup Alert SOS
    if (action === 'RESOLVE_SOS') {
      const sosId = sanitizeText(body.sosId || '', 80);
      const resolutionNote = sanitizeText(body.resolutionNote || 'Ditangani tim lapangan Indramayu', 250);

      if (!sosId) return sendError(res, 'SOS ID wajib diisi.', 400, 'MISSING_SOS_ID');

      await db.collection('sos_alerts').doc(sosId).update({
        status: 'RESOLVED',
        resolutionNote,
        resolvedBy: authCtx.uid,
        resolvedAt: FieldValue.serverTimestamp()
      });

      await db.collection('audit_logs').add({
        actorUid: authCtx.uid,
        action: 'RESOLVE_SOS_ALERT',
        target: `SOS #${sosId} - ${resolutionNote}`,
        ip,
        timestamp: FieldValue.serverTimestamp()
      });

      return sendSuccess(res, { sosId }, 'Sinyal darurat SOS ditandai selesai ditangani.');
    }

    return sendError(res, 'Aksi dispatch tidak dikenali.', 400, 'INVALID_ACTION');
  }
};
