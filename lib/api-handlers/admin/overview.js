const { db } = require('../_lib/firebaseAdmin');
const { sendSuccess, methodNotAllowed } = require('../_lib/responseHelper');
const { requireSuperAdmin, fail } = require('./_shared');

/**
 * GET /api/admin/overview — hitungan ringkas untuk panel super admin.
 * Memakai query count() agregasi agar hemat kuota baca Firestore.
 */
async function countOf(query) {
  try {
    const snap = await query.count().get();
    return snap.data().count || 0;
  } catch (_) {
    return null;
  }
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    const now = new Date();
    const jakarta = new Date(now.getTime() + 7 * 60 * 60 * 1000);
    const startOfDayUtc = Date.UTC(jakarta.getUTCFullYear(), jakarta.getUTCMonth(), jakarta.getUTCDate()) - 7 * 60 * 60 * 1000;

    const roles = ['customer', 'driver', 'resto', 'lapak_umkm', 'admin_ops', 'super_admin'];
    const usersByRole = {};
    for (const role of roles) {
      usersByRole[role] = await countOf(db.collection('users').where('role', '==', role));
    }

    const [usersTotal, ordersToday, ordersSearching, ordersActive, paymentProofPending, withdrawalsPending, reportsOpen, usersSuspended,
      partnerApplicationsPending, sosOpen, driversOnline, ordersCompletedToday, lapakTotal, lapakPending, driverCashoutsPending] =
      await Promise.all([
        countOf(db.collection('users')),
        countOf(db.collection('orders').where('createdAt', '>=', new Date(startOfDayUtc))),
        countOf(db.collection('orders').where('status', '==', 'searching_driver')),
        countOf(db.collection('orders').where('status', 'in', ['waiting_resto', 'searching_driver', 'driver_assigned', 'driver_arrived', 'shopping_in_progress', 'picked_up', 'on_the_way'])),
        countOf(db.collection('orders').where('paymentStatus', '==', 'proof_uploaded')),
        countOf(db.collection('withdrawals').where('status', '==', 'PENDING')),
        countOf(db.collection('order_reports').where('status', '==', 'open')),
        countOf(db.collection('users').where('status', '==', 'suspended')),
        countOf(db.collection('partner_applications').where('status', '==', 'PENDING')),
        countOf(db.collection('sos_alerts').where('status', '==', 'OPEN')),
        countOf(db.collection('driver_profiles').where('isOnline', '==', true)),
        countOf(db.collection('orders').where('completedAt', '>=', new Date(startOfDayUtc))),
        countOf(db.collection('resto_profiles').where('storeType', '==', 'lapak_umkm')),
        countOf(db.collection('resto_profiles').where('storeType', '==', 'lapak_umkm').where('status', '==', 'pending')),
        countOf(db.collection('driver_cashouts').where('status', '==', 'pending'))
      ]);

    return sendSuccess(res, {
      usersTotal,
      usersByRole,
      usersSuspended,
      ordersToday,
      ordersSearching,
      ordersActive,
      paymentProofPending,
      withdrawalsPending,
      reportsOpen,
      partnerApplicationsPending,
      sosOpen,
      driversOnline,
      ordersCompletedToday,
      lapakTotal,
      lapakPending,
      driverCashoutsPending,
      generatedAt: new Date().toISOString()
    });
  } catch (err) {
    return fail(res, err, '[ADMIN_OVERVIEW_ERROR]');
  }
};
