const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { logActivity } = require('../shared/activity-log');
const { isInsideIndramayu } = require('../_lib/geoIndramayu');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText,
  sanitizeNumber
} = require('../_lib/responseHelper');

/**
 * Manajemen Status Online/Offline, GPS Real-Time, Filter Layanan, Uang Modal & Tujuan Searah Driver
 * GET  /api/driver/status-location -> Ambil profil driver & zona ramai (Heatmap Indramayu)
 * POST /api/driver/status-location -> Update isOnline, GPS lat/lng, serviceFilters, maxCashModal, atau myDestination
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['driver', 'super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'drv_loc', maxRequests: 90, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  const drvRef = db.collection('driver_profiles').doc(authCtx.uid);
  const drvSnap = await drvRef.get();

  let profile = drvSnap.exists
    ? drvSnap.data()
    : {
        uid: authCtx.uid,
        vehicleType: 'MOTOR',
        plateNumber: 'E 0000 RJ',
        vehicleModel: 'Armada ReangJek',
        isOnline: false,
        lat: -6.3264,
        lng: 108.3200,
        serviceFilters: ['REANG_BIKE', 'REANG_FOOD', 'REANG_MART', 'REANG_JASTIP', 'REANG_EXPRESS'],
        maxCashModal: 100000,
        turboAccept: false,
        myDestination: null,
        creditBalance: 25000,
        cashBalance: 0,
        rating: 5.0,
        totalTrips: 0
      };

  if (!drvSnap.exists) {
    await drvRef.set({ ...profile, createdAt: FieldValue.serverTimestamp() });
  }

  if (req.method === 'GET') {
    // Heatmap zona ramai order di Kabupaten Indramayu
    const indramayuHotspots = [
      { area: 'Alun-Alun & Simpang Lima Indramayu', demand: 'Tinggi', lat: -6.3264, lng: 108.3200 },
      { area: 'Pasar & Stasiun Jatibarang', demand: 'Sangat Tinggi', lat: -6.4735, lng: 108.3052 },
      { area: 'Pasar Karangampel', demand: 'Tinggi', lat: -6.4622, lng: 108.4519 },
      { area: 'Alun-Alun Haurgeulis', demand: 'Sedang', lat: -6.4581, lng: 107.9432 },
      { area: 'Pantai & TPI Karangsong', demand: 'Sedang', lat: -6.3075, lng: 108.3662 }
    ];

    return sendSuccess(res, {
      profile,
      hotspots: indramayuHotspots
    });
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const updates = {
      updatedAt: FieldValue.serverTimestamp()
    };

    if (typeof body.isOnline === 'boolean') {
      if (body.isOnline && Number(profile.creditBalance || 0) < 0) {
          return sendError(res, "Saldo Dompet Kredit tidak boleh minus.", 400, "LOW_CREDIT_BALANCE");
        }
      updates.isOnline = body.isOnline;
    }

    if (body.lat !== undefined && body.lng !== undefined) {
      const lat = Number(body.lat);
      const lng = Number(body.lng);
      if (isInsideIndramayu(lat, lng)) {
        updates.lat = lat;
        updates.lng = lng;
        updates.lastLat = lat;
        updates.lastLng = lng;
      }
    } else if (body.isOnline === true) {
      const curLat = Number(profile.lat !== undefined ? profile.lat : profile.lastLat);
      const curLng = Number(profile.lng !== undefined ? profile.lng : profile.lastLng);
      if (Number.isFinite(curLat) && Number.isFinite(curLng)) {
        updates.lat = curLat;
        updates.lng = curLng;
        updates.lastLat = curLat;
        updates.lastLng = curLng;
      } else {
        updates.lat = -6.3264;
        updates.lng = 108.3200;
        updates.lastLat = -6.3264;
        updates.lastLng = 108.3200;
      }
    }

    if (Array.isArray(body.serviceFilters)) {
      updates.serviceFilters = body.serviceFilters
        .map((s) => sanitizeText(s, 30))
        .filter(Boolean)
        .slice(0, 12);
    }

    if (body.maxCashModal !== undefined) {
      updates.maxCashModal = sanitizeNumber(body.maxCashModal, 100000, 0, 5000000);
    }

    if (typeof body.turboAccept === 'boolean') {
      updates.turboAccept = body.turboAccept;
    }

    if (body.plateNumber) {
      updates.plateNumber = sanitizeText(body.plateNumber, 20).toUpperCase();
    }

    if (body.vehicleModel) {
      updates.vehicleModel = sanitizeText(body.vehicleModel, 60);
    }

    // Fitur Tujuan Searah (My Destination) maksimal 2x per hari
    if (body.myDestination !== undefined) {
      if (body.myDestination === null) {
        updates.myDestination = null;
      } else {
        updates.myDestination = {
          address: sanitizeText(body.myDestination.address || 'Arah Pulang Indramayu', 150),
          lat: sanitizeNumber(body.myDestination.lat, -6.3264, -6.65, -6.20),
          lng: sanitizeNumber(body.myDestination.lng, 108.3200, 107.85, 108.55),
          active: true
        };
      }
    }

    await drvRef.set(updates, { merge: true });
    // Hanya perubahan online/offline yang dicatat; update lokasi tidak pernah dicatat.
    if (typeof body.isOnline === 'boolean' && Boolean(profile.isOnline) !== body.isOnline) {
      await logActivity(authCtx, body.isOnline ? 'driver_online' : 'driver_offline',
        body.isOnline ? 'Mulai online, siap menerima order.' : 'Berhenti online (offline).',
        { targetType: 'user', targetId: authCtx.uid });
    }
    const freshSnap = await drvRef.get();

    return sendSuccess(res, { profile: freshSnap.data() }, 'Status & pengaturan mitra driver diperbarui.');
  }
};
