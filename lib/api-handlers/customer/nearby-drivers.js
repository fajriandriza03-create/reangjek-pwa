const { db } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendSuccess, sendError, methodNotAllowed, sanitizeNumber, sanitizeText } =
  require('../_lib/responseHelper');
const { canonicalStatusOf, driverIdOf } = require('../shared/order-status');

/**
 * Driver aktif di sekitar titik jemput.
 * GET /api/customer/nearby-drivers?lat=&lng=&radiusKm=15&orderId=
 *
 * Privasi lokasi (penting):
 * - Koordinat PERSIS hanya untuk driver yang sedang melayani order aktif
 *   milik pelanggan yang login (atau driver itu sendiri / super_admin).
 * - Akun login biasa (termasuk admin_ops, yang memang tidak boleh melihat
 *   koordinat persis driver) hanya menerima area umum: lat/lng dibulatkan
 *   ke 2 desimal (~1 km), jarak dibulatkan 0,5 km, tanpa uid driver.
 * - Driver tanpa koordinat asli tidak ditampilkan (tidak dikarang di
 *   titik tengah kota), dan lokasi basi >20 menit dibuang.
 * Respons tetap { radiusKm, count, drivers[] } supaya radar pelanggan
 * yang ada tetap jalan; tiap driver membawa exact: true|false.
 */

const ACTIVE_WITH_DRIVER = [
  'driver_assigned', 'driver_arrived', 'shopping_in_progress',
  'picked_up', 'on_the_way'
];
const MAX_LOCATION_AGE_MS = 20 * 60 * 1000;

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function toMillis(ts) {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.toDate === 'function') return ts.toDate().getTime();
  if (typeof ts._seconds === 'number') return ts._seconds * 1000;
  if (typeof ts.seconds === 'number') return ts.seconds * 1000;
  const n = new Date(ts).getTime();
  return Number.isFinite(n) ? n : 0;
}

function coordsOf(d) {
  const lat = Number(d.lat != null ? d.lat : d.lastLat);
  const lng = Number(d.lng != null ? d.lng : d.lastLng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  if (lat === 0 && lng === 0) return null;
  return { lat, lng };
}

function isFresh(d, nowMs) {
  const updMs = Math.max(
    toMillis(d.lastLocationAt), toMillis(d.updatedAt), toMillis(d.locationUpdatedAt));
  // Tanpa cap waktu sama sekali = tidak bisa dibuktikan segar, buang.
  return updMs > 0 && (nowMs - updMs) <= MAX_LOCATION_AGE_MS;
}

const round2 = (n) => Math.round(n * 100) / 100;
const roundHalf = (n) => Math.round(n * 2) / 2;

/**
 * Driver yang boleh dilihat persis oleh pemanggil: driver pada order
 * aktif miliknya sendiri. orderId bila diberikan harus order miliknya;
 * tanpa orderId, order aktif miliknya dicari (maks 30, sama seperti
 * endpoint notifikasi).
 */
async function exactDriverIdsFor(authCtx, orderId) {
  const exact = new Set();
  const role = (authCtx.user && authCtx.user.role) || '';
  if (role === 'driver') exact.add(authCtx.uid);
  if (role !== 'customer') return exact;

  if (orderId) {
    const snap = await db.collection('orders').doc(orderId).get();
    if (snap.exists) {
      const order = snap.data() || {};
      const driverId = driverIdOf(order);
      if (order.customerId === authCtx.uid && driverId &&
          ACTIVE_WITH_DRIVER.includes(canonicalStatusOf(order))) {
        exact.add(driverId);
      }
    }
    return exact;
  }

  const snap = await db.collection('orders')
    .where('customerId', '==', authCtx.uid).limit(30).get();
  snap.docs.forEach((doc) => {
    const order = doc.data() || {};
    const driverId = driverIdOf(order);
    if (driverId && ACTIVE_WITH_DRIVER.includes(canonicalStatusOf(order))) {
      exact.add(driverId);
    }
  });
  return exact;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') {
    return methodNotAllowed(res, ['GET']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!checkRateLimit(req, res, {
    prefix: 'nearby_drivers', maxRequests: 60, windowMs: 60000, uid: authCtx.uid
  })) return;

  try {
    const q = req.query || {};
    const lat = Number(q.lat);
    const lng = Number(q.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return sendError(res, 'Koordinat titik jemput tidak valid.', 400, 'INVALID_COORDS');
    }
    const radiusKm = sanitizeNumber(q.radiusKm, 15, 1, 15);
    const orderId = sanitizeText(q.orderId || '', 80);
    const nowMs = Date.now();
    const role = (authCtx.user && authCtx.user.role) || '';
    const exactIds = role === 'super_admin'
      ? null // null = semua persis, khusus super_admin
      : await exactDriverIdsFor(authCtx, orderId);

    const byUid = new Map();
    const collect = (uid, d) => {
      if (byUid.has(uid)) return;
      const coords = coordsOf(d);
      if (!coords || !isFresh(d, nowMs)) return;
      const distanceKm = haversineKm(lat, lng, coords.lat, coords.lng);
      if (distanceKm > radiusKm) return;
      byUid.set(uid, { uid, ...coords, distanceKm, data: d });
    };

    const snap = await db.collection('driver_profiles')
      .where('isOnline', '==', true).limit(100).get();
    snap.forEach((doc) => collect(doc.id, doc.data() || {}));

    try {
      const uSnap = await db.collection('users')
        .where('isOnline', '==', true).limit(100).get();
      uSnap.forEach((doc) => {
        const u = doc.data() || {};
        if (String(u.role || '').toLowerCase() !== 'driver') return;
        collect(doc.id, u);
      });
    } catch (_) { /* profil driver sudah cukup bila query users gagal */ }

    const drivers = [...byUid.values()]
      .sort((a, b) => a.distanceKm - b.distanceKm)
      .slice(0, 25)
      .map((entry) => {
        const d = entry.data;
        const exact = exactIds === null || exactIds.has(entry.uid);
        const vehicleType = sanitizeText(d.vehicleType || 'MOTOR', 30);
        const vehicleModel = sanitizeText(d.vehicleModel || d.vehicleBrand || 'Armada ReangJek', 60);
        const rating = Number.isFinite(Number(d.rating))
          ? Number(d.rating).toFixed(1) : '5.0';
        if (exact) {
          return {
            uid: entry.uid,
            lat: entry.lat,
            lng: entry.lng,
            exact: true,
            distanceKm: Number(entry.distanceKm.toFixed(2)),
            etaMinutes: Math.max(1, Math.round((entry.distanceKm / 25) * 60)),
            vehicleType,
            vehicleModel,
            rating
          };
        }
        // Area umum saja: tanpa uid, koordinat/jarak kasar.
        const coarseDistance = roundHalf(entry.distanceKm);
        return {
          lat: round2(entry.lat),
          lng: round2(entry.lng),
          exact: false,
          distanceKm: coarseDistance,
          etaMinutes: Math.max(1, Math.round((coarseDistance / 25) * 60)),
          vehicleType,
          vehicleModel,
          rating
        };
      });

    return sendSuccess(res, {
      radiusKm,
      count: drivers.length,
      drivers
    });
  } catch (err) {
    console.error('[NEARBY_DRIVERS_ERR]', err);
    return sendError(res, 'Gagal memuat driver aktif dalam radius.', 500, 'NEARBY_DRIVERS_ERROR');
  }
};
