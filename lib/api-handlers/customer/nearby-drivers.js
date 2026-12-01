const { db } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError, methodNotAllowed, sanitizeNumber } = require('../_lib/responseHelper');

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
  return Number((R * c).toFixed(2));
}

function toMillis(ts) {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts._seconds === 'number') return ts._seconds * 1000;
  const n = new Date(ts).getTime();
  return Number.isFinite(n) ? n : 0;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') {
    return methodNotAllowed(res, ['GET']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;

  try {
    const q = req.query || {};
    const lat = Number(q.lat);
    const lng = Number(q.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return sendError(res, 'Koordinat titik jemput tidak valid.', 400, 'INVALID_COORDS');
    }

    const radiusKm = sanitizeNumber(q.radiusKm, 15, 1, 15);
    const maxAgeMs = 20 * 60 * 1000;
    const nowMs = Date.now();

    const snap = await db.collection('driver_profiles')
      .where('isOnline', '==', true)
      .limit(100)
      .get();

    const drivers = [];
    snap.forEach((doc) => {
      const d = doc.data() || {};
      const dLat = Number((d.lat !== undefined && d.lat !== null) ? d.lat : ((d.lastLat !== undefined && d.lastLat !== null) ? d.lastLat : -6.3264));
      const dLng = Number((d.lng !== undefined && d.lng !== null) ? d.lng : ((d.lastLng !== undefined && d.lastLng !== null) ? d.lastLng : 108.3200));
      if (!Number.isFinite(dLat) || !Number.isFinite(dLng)) return;

      const updMs = toMillis(d.updatedAt);
      if (updMs > 0 && (nowMs - updMs) > maxAgeMs) return;

      const distanceKm = haversineKm(lat, lng, dLat, dLng);
      if (distanceKm <= radiusKm) {
        const etaMinutes = Math.max(1, Math.round((distanceKm / 25) * 60));
        drivers.push({
          uid: doc.id,
          lat: dLat,
          lng: dLng,
          distanceKm,
          etaMinutes,
          vehicleType: d.vehicleType || 'MOTOR',
          vehicleModel: d.vehicleModel || 'Armada ReangJek',
          rating: Number(d.rating || 5).toFixed(1)
        });
      }
    });

    try {
        const seen = new Set(drivers.map((x) => x.uid));
        const uSnap = await db.collection('users').where('isOnline', '==', true).limit(100).get();
        uSnap.forEach((udoc) => {
          if (seen.has(udoc.id)) return;
          const u = udoc.data() || {};
          if (String(u.role || '').toLowerCase() !== 'driver') return;
          const uLat = Number((u.lastLat !== undefined && u.lastLat !== null) ? u.lastLat : ((u.lat !== undefined && u.lat !== null) ? u.lat : -6.3264));
          const uLng = Number((u.lastLng !== undefined && u.lastLng !== null) ? u.lastLng : ((u.lng !== undefined && u.lng !== null) ? u.lng : 108.3200));
          if (!Number.isFinite(uLat) || !Number.isFinite(uLng)) return;
          const dist = haversineKm(lat, lng, uLat, uLng);
          if (dist <= radiusKm) {
            const eta = Math.max(1, Math.round((dist / 25) * 60));
            drivers.push({
              uid: udoc.id,
              lat: uLat,
              lng: uLng,
              distanceKm: dist,
              etaMinutes: eta,
              vehicleType: u.vehicleType || 'MOTOR',
              vehicleModel: u.vehicleModel || 'Armada ReangJek',
              rating: Number(u.rating || 5).toFixed(1)
            });
            seen.add(udoc.id);
          }
        });
      } catch (_) {}
      drivers.sort((a, b) => a.distanceKm - b.distanceKm);

    return sendSuccess(res, {
      radiusKm,
      count: drivers.length,
      drivers: drivers.slice(0, 25)
    });
  } catch (err) {
    console.error('[NEARBY_DRIVERS_ERR]', err);
    return sendError(res, 'Gagal memuat driver aktif dalam radius.', 500, 'NEARBY_DRIVERS_ERROR');
  }
};
