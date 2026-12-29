const { db } = require('../_lib/firebaseAdmin');
const { sendSuccess, methodNotAllowed } = require('../_lib/responseHelper');
const { requireSuperAdmin, tsToIso, fail } = require('./_shared');
const { canonicalStatusOf, driverIdOf } = require('../shared/order-status');

/**
 * GET /api/admin/ops — Live ops Super Admin: driver online + order
 * berjalan. Tanpa polling: panel memuat saat tab dibuka / muat ulang,
 * hemat kuota Spark.
 *
 * Sumber kebenaran status online HANYA users.isOnline (ditulis
 * toggle_online driver). driver_profiles hanya pelengkap kendaraan/
 * rating untuk driver yang sudah online menurut users; field online
 * lama di profil tidak menentukan hitungan.
 */
const ACTIVE_STATUSES = [
  'waiting_resto', 'searching_driver', 'driver_assigned',
  'driver_arrived', 'shopping_in_progress', 'picked_up', 'on_the_way'
];

function minutesSince(iso) {
  if (!iso) return null;
  const ms = Date.now() - Date.parse(iso);
  return Number.isNaN(ms) ? null : Math.max(0, Math.round(ms / 60000));
}

function numOrNull(v) {
  return v != null && Number.isFinite(Number(v)) ? Number(v) : null;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    const [userSnap, orderSnap] = await Promise.all([
      db.collection('users').where('role', '==', 'driver')
        .where('isOnline', '==', true).limit(60).get(),
      // Varian huruf besar lama ikut diambil; status akhir kanonis.
      db.collection('orders')
        .where('status', 'in', ACTIVE_STATUSES.concat(
          ACTIVE_STATUSES.map((s) => s.toUpperCase())))
        .limit(60).get()
    ]);

    // Pelengkap profil hanya untuk driver online menurut users.
    const profiles = new Map();
    if (userSnap.docs.length && typeof db.getAll === 'function') {
      try {
        const snaps = await db.getAll(
          ...userSnap.docs.map((doc) => db.collection('driver_profiles').doc(doc.id)));
        snaps.forEach((snap) => {
          if (snap && snap.exists) profiles.set(snap.id, snap.data() || {});
        });
      } catch (_) { /* pelengkap saja; daftar online tetap dari users */ }
    }

    const activeOrders = orderSnap.docs.map((doc) => {
      const d = doc.data() || {};
      const status = canonicalStatusOf(d);
      const createdAt = tsToIso(d.createdAt);
      return {
        id: doc.id,
        orderCode: d.orderCode || '',
        serviceType: d.serviceType || '',
        serviceName: d.serviceName || '',
        status,
        customerName: d.customerName || '',
        customerPhone: d.customerPhone || '',
        driverId: driverIdOf(d),
        driverName: d.driverName || (d.driverSnapshot && d.driverSnapshot.name) || '',
        pickupAddress: (d.pickup && d.pickup.address) || '',
        dropoffAddress: (d.dropoff && d.dropoff.address) || '',
        totalAmount: Number(d.totalAmount || d.finalGrandTotal || 0),
        waitingMinutes: status === 'searching_driver' ? minutesSince(createdAt) : null,
        createdAt,
        updatedAt: tsToIso(d.updatedAt)
      };
    }).filter((o) => ACTIVE_STATUSES.includes(o.status))
      .sort((a, b) => {
        const aw = a.waitingMinutes == null ? -1 : a.waitingMinutes;
        const bw = b.waitingMinutes == null ? -1 : b.waitingMinutes;
        if (bw !== aw) return bw - aw;
        return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
      });

    const busyDriverIds = new Set(activeOrders.map((o) => o.driverId).filter(Boolean));
    const driversOnline = userSnap.docs.map((doc) => {
      const d = doc.data() || {};
      const p = profiles.get(doc.id) || {};
      return {
        uid: doc.id,
        name: d.name || p.name || '',
        phone: d.phone || p.phone || '',
        vehicleType: d.vehicleType || p.vehicleType || '',
        plateNumber: d.plateNumber || p.plateNumber || '',
        vehicleModel: d.vehicleBrand || p.vehicleModel || '',
        rating: numOrNull(d.rating != null ? d.rating : p.rating),
        totalTrips: Number(p.totalTrips || d.totalTrips || 0),
        lat: numOrNull(d.lastLat),
        lng: numOrNull(d.lastLng),
        lastSeenAt: tsToIso(d.lastLocationAt || d.updatedAt),
        busy: busyDriverIds.has(doc.id)
      };
    }).sort((a, b) =>
      Number(a.busy) - Number(b.busy) || String(a.name).localeCompare(String(b.name)));

    return sendSuccess(res, {
      driversOnline,
      activeOrders,
      counts: {
        driversOnline: driversOnline.length,
        driversFree: driversOnline.filter((d) => !d.busy).length,
        ordersSearching: activeOrders.filter((o) => o.status === 'searching_driver').length,
        ordersActive: activeOrders.length
      },
      generatedAt: new Date().toISOString()
    });
  } catch (err) {
    return fail(res, err, '[ADMIN_OPS_ERROR]');
  }
};
