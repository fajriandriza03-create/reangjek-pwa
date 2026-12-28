const { sendSuccess, methodNotAllowed } = require('../_lib/responseHelper');
const {
  db, requireOps, fail, countOf, startOfJakartaDay, isMangkalActive,
  ACTIVE_ORDER_STATUSES
} = require('./_shared');

/**
 * GET /api/ops/overview
 * Hitungan operasional Admin Operasional, baca-saja.
 * Hanya jumlah (pesanan, mitra, antrean), tanpa omset/nominal/saldo.
 * Antrean pencairan hanya jumlahnya untuk dipantau; persetujuan dan
 * nominalnya khusus Super Admin.
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const authCtx = await requireOps(req, res);
  if (!authCtx) return;

  try {
    const startOfDay = startOfJakartaDay();
    const [
      ordersTodaySnap, ordersActive, ordersWaitingResto, ordersSearching,
      ordersCompletedToday, ordersCancelledToday,
      customersTotal, driversTotal, usersSuspended,
      partnerApplicationsPending, sosOpen, reportsOpen,
      withdrawalsPending, driverProfilesOnlineSnap, driverUsersOnlineSnap,
      storeSnap
    ] = await Promise.all([
      db.collection('orders').where('createdAt', '>=', startOfDay).limit(500).get(),
      countOf(db.collection('orders').where('status', 'in', ACTIVE_ORDER_STATUSES)),
      countOf(db.collection('orders').where('status', '==', 'waiting_resto')),
      countOf(db.collection('orders').where('status', '==', 'searching_driver')),
      countOf(db.collection('orders').where('completedAt', '>=', startOfDay)),
      countOf(db.collection('orders').where('cancelledAt', '>=', startOfDay)),
      countOf(db.collection('users').where('role', '==', 'customer')),
      countOf(db.collection('users').where('role', '==', 'driver')),
      countOf(db.collection('users').where('status', '==', 'suspended')),
      countOf(db.collection('partner_applications').where('status', '==', 'PENDING')),
      countOf(db.collection('sos_alerts').where('status', 'in', ['OPEN', 'IN_PROGRESS'])),
      countOf(db.collection('order_reports').where('status', 'in', ['open', 'in_progress'])),
      countOf(db.collection('withdrawals').where('status', '==', 'PENDING')),
      db.collection('driver_profiles').where('isOnline', '==', true).limit(200).get(),
      db.collection('users').where('role', '==', 'driver').where('isOnline', '==', true).limit(200).get(),
      db.collection('resto_profiles').limit(300).get()
    ]);

    // Pesanan hari ini per layanan/status (dihitung dari maks 500 pesanan).
    const ordersByServiceToday = {};
    const ordersByStatusToday = {};
    ordersTodaySnap.docs.forEach((doc) => {
      const d = doc.data() || {};
      const service = String(d.serviceType || 'lainnya');
      const status = String(d.status || 'lainnya');
      ordersByServiceToday[service] = (ordersByServiceToday[service] || 0) + 1;
      ordersByStatusToday[status] = (ordersByStatusToday[status] || 0) + 1;
    });

    const onlineIds = new Set();
    driverProfilesOnlineSnap.docs.forEach((doc) => onlineIds.add(doc.id));
    driverUsersOnlineSnap.docs.forEach((doc) => onlineIds.add(doc.id));

    let restoTotal = 0;
    let restoOpen = 0;
    let lapakTotal = 0;
    let lapakMangkal = 0;
    let lapakPending = 0;
    const nowMs = Date.now();
    storeSnap.docs.forEach((doc) => {
      const d = doc.data() || {};
      if (d.storeType === 'lapak_umkm') {
        lapakTotal += 1;
        if (isMangkalActive(d, nowMs)) lapakMangkal += 1;
        if ((d.verificationStatus || d.status || 'pending') === 'pending') lapakPending += 1;
      } else {
        restoTotal += 1;
        if (d.isOpen !== false) restoOpen += 1;
      }
    });

    return sendSuccess(res, {
      ordersToday: ordersTodaySnap.size,
      ordersTodayTruncated: ordersTodaySnap.size >= 500,
      ordersByServiceToday,
      ordersByStatusToday,
      ordersActive,
      ordersWaitingResto,
      ordersSearching,
      ordersCompletedToday,
      ordersCancelledToday,
      customersTotal,
      driversTotal,
      driversOnline: onlineIds.size,
      usersSuspended,
      restoTotal,
      restoOpen,
      lapakTotal,
      lapakMangkal,
      lapakPending,
      partnerApplicationsPending,
      sosOpen,
      reportsOpen,
      withdrawalsPending,
      generatedAt: new Date().toISOString()
    });
  } catch (err) {
    return fail(res, err, '[OPS_OVERVIEW_ERROR]');
  }
};
