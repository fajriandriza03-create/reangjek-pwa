/**
 * POST /api/customer/ride-quote — estimasi tarif ReangBike & ReangCar.
 * Login wajib. Body: { pickup: {lat, lng}, dropoff: {lat, lng} }
 * (bentuk datar pickupLat/pickupLng/dropoffLat/dropoffLng juga diterima).
 * Harga/jarak dari HP diabaikan total; semua dihitung server (ride-fare).
 */
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { isValidCoord, rawHaversineKm, quote } = require('../shared/ride-fare');

function readPoint(body, key) {
  const p = body?.[key] || {};
  return {
    lat: p.lat ?? body?.[`${key}Lat`],
    lng: p.lng ?? body?.[`${key}Lng`]
  };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;

  try {
    const body = req.body || {};
    const pickup = readPoint(body, 'pickup');
    const dropoff = readPoint(body, 'dropoff');

    if (!isValidCoord(pickup.lat, pickup.lng) || !isValidCoord(dropoff.lat, dropoff.lng)) {
      return sendError(
        res,
        'Titik jemput dan tujuan wajib dipilih di peta (koordinat tidak valid).',
        400,
        'COORD_REQUIRED'
      );
    }

    const from = { lat: Number(pickup.lat), lng: Number(pickup.lng) };
    const to = { lat: Number(dropoff.lat), lng: Number(dropoff.lng) };

    // Samakan dengan order-create: titik sama / terlalu dekat tidak bisa diorder,
    // jadi quote-nya juga ditolak supaya pelanggan tidak lihat harga lalu gagal.
    if (!(rawHaversineKm(from.lat, from.lng, to.lat, to.lng) > 0.05)) {
      return sendError(
        res,
        'Titik jemput dan tujuan terlalu dekat. Pilih tujuan yang berbeda.',
        400,
        'SAME_LOCATION'
      );
    }

    const [motor, mobil] = await Promise.all([
      quote('reangbike', from, to),
      quote('reangcar', from, to)
    ]);

    return sendSuccess(res, {
      distanceKm: motor.distanceKm,
      routeDurationMin: motor.routeDurationMin,
      routeSource: motor.routeSource,
      routeGeometry: motor.routeGeometry,
      quotes: { reangbike: motor, reangcar: mobil },
      motor,
      mobil
    });
  } catch (err) {
    if (err && err.code === 'ROUTE_UNAVAILABLE') {
      return sendError(res, 'Rute jalan belum bisa dihitung. Coba lagi sebentar.', 503, 'ROUTE_UNAVAILABLE');
    }
    console.error('ride-quote:', err && err.message);
    return sendError(res, 'Gagal menghitung tarif. Coba lagi sebentar.', 500, 'RIDE_QUOTE_ERROR');
  }
};
