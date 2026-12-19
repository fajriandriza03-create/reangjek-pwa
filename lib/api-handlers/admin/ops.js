const { db } = require('../_lib/firebaseAdmin');
const { sendSuccess, methodNotAllowed } = require('../_lib/responseHelper');
const { requireSuperAdmin, tsToIso, fail } = require('./_shared');

/**
 * GET /api/admin/ops — Live ops sederhana (Super Admin v2 Tahap A).
 * Daftar driver online + order berjalan. Tanpa peta dan tanpa polling:
 * panel memuat saat tab dibuka / tombol muat ulang, hemat kuota Spark.
 *
 * Sumber status online ada dua di kode lama (users.isOnline dari
 * driver/orders toggle_online, driver_profiles.isOnline dari
 * driver/status-location). Keduanya digabung: driver dianggap online
 * bila salah satu true, dan sumbernya ditampilkan agar tidak membingungkan.
 */
const ACTIVE_STATUSES = ['searching_driver', 'driver_assigned', 'driver_arrived', 'shopping_in_progress', 'on_the_way'];

function minutesSince(iso) {
  if (!iso) return null;
  const ms = Date.now() - Date.parse(iso);
  return Number.isNaN(ms) ? null : Math.max(0, Math.round(ms / 60000));
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    const [profileSnap, userSnap, orderSnap] = await Promise.all([
      db.collection('driver_profiles').where('isOnline', '==', true).limit(60).get(),
      db.collection('users').where('role', '==', 'driver').where('isOnline', '==', true).limit(60).get(),
      db.collection('orders').where('status', 'in', ACTIVE_STATUSES).limit(60).get()
    ]);

    const driversByUid = new Map();
    profileSnap.docs.forEach((doc) => {
      const d = doc.data() || {};
      driversByUid.set(doc.id, {
        uid: doc.id,
        name: d.name || '',
        phone: d.phone || '',
        vehicleType: d.vehicleType || '',
        plateNumber: d.plateNumber || '',
        vehicleModel: d.vehicleModel || '',
        rating: d.rating != null ? Number(d.rating) : null,
        totalTrips: Number(d.totalTrips || 0),
        lat: Number.isFinite(Number(d.lat)) ? Number(d.lat) : null,
        lng: Number.isFinite(Number(d.lng)) ? Number(d.lng) : null,
        lastSeenAt: tsToIso(d.updatedAt),
        onlineSource: 'profil driver'
      });
    });
    userSnap.docs.forEach((doc) => {
      const d = doc.data() || {};
      const existing = driversByUid.get(doc.id);
      if (existing) {
        existing.name = existing.name || d.name || '';
        existing.phone = existing.phone || d.phone || '';
        existing.vehicleType = existing.vehicleType || d.vehicleType || '';
        existing.plateNumber = existing.plateNumber || d.plateNumber || '';
        existing.onlineSource = 'profil + akun';
      } else {
        driversByUid.set(doc.id, {
          uid: doc.id,
          name: d.name || '',
          phone: d.phone || '',
          vehicleType: d.vehicleType || '',
          plateNumber: d.plateNumber || '',
          vehicleModel: d.vehicleBrand || '',
          rating: d.rating != null ? Number(d.rating) : null,
          totalTrips: 0,
          lat: Number.isFinite(Number(d.lastLat)) ? Number(d.lastLat) : null,
          lng: Number.isFinite(Number(d.lastLng)) ? Number(d.lastLng) : null,
          lastSeenAt: tsToIso(d.lastLocationAt || d.updatedAt),
          onlineSource: 'akun'
        });
      }
    });

    const activeOrders = orderSnap.docs.map((doc) => {
      const d = doc.data() || {};
      const createdAt = tsToIso(d.createdAt);
      return {
        id: doc.id,
        orderCode: d.orderCode || '',
        serviceType: d.serviceType || '',
        serviceName: d.serviceName || '',
        status: d.status || '',
        orderStatus: d.orderStatus || '',
        customerName: d.customerName || '',
        customerPhone: d.customerPhone || '',
        driverId: d.driverId || d.driverUid || null,
        driverName: d.driverName || (d.driverSnapshot && d.driverSnapshot.name) || '',
        pickupAddress: (d.pickup && d.pickup.address) || '',
        dropoffAddress: (d.dropoff && d.dropoff.address) || '',
        totalAmount: Number(d.totalAmount || d.finalGrandTotal || 0),
        waitingMinutes: d.status === 'searching_driver' ? minutesSince(createdAt) : null,
        createdAt,
        updatedAt: tsToIso(d.updatedAt)
      };
    }).sort((a, b) => {
      // Order mencari driver paling lama menunggu tampil paling atas.
      const aw = a.waitingMinutes == null ? -1 : a.waitingMinutes;
      const bw = b.waitingMinutes == null ? -1 : b.waitingMinutes;
      if (bw !== aw) return bw - aw;
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });

    const busyDriverIds = new Set(activeOrders.map((o) => o.driverId).filter(Boolean));
    const driversOnline = Array.from(driversByUid.values())
      .map((d) => ({ ...d, busy: busyDriverIds.has(d.uid) }))
      .sort((a, b) => Number(a.busy) - Number(b.busy) || String(a.name).localeCompare(String(b.name)));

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
