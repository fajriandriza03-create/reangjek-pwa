/**
 * Engine Geofencing Kabupaten Indramayu, POI Lokal, & Kalkulasi Tarif ReangJek
 */

// Bounding Box Wilayah Kabupaten Indramayu (31 Kecamatan)
const INDRAMAYU_BOUNDS = {
  minLat: -6.6500,
  maxLat: -6.2000,
  minLng: 107.8500,
  maxLng: 108.5500
};

// Titik Jemput Populer (POI Hijau Indramayu)
const INDRAMAYU_POIS = [
  { id: 'poi-alun', name: 'Alun-Alun Puspawangi Indramayu', district: 'Indramayu', lat: -6.3264, lng: 108.3200 },
  { id: 'poi-simpang5', name: 'Bundaran Simpang Lima Indramayu', district: 'Indramayu', lat: -6.3389, lng: 108.3247 },
  { id: 'poi-rsud-imy', name: 'RSUD Kabupaten Indramayu', district: 'Indramayu', lat: -6.3323, lng: 108.3282 },
  { id: 'poi-karangsong', name: 'Pantai & TPI Karangsong', district: 'Indramayu', lat: -6.3075, lng: 108.3662 },
  { id: 'poi-psr-jtbrg', name: 'Pasar Baru Jatibarang', district: 'Jatibarang', lat: -6.4735, lng: 108.3052 },
  { id: 'poi-sta-jtbrg', name: 'Stasiun Kereta Api Jatibarang', district: 'Jatibarang', lat: -6.4718, lng: 108.3081 },
  { id: 'poi-hargelis', name: 'Alun-Alun Haurgeulis', district: 'Haurgeulis', lat: -6.4581, lng: 107.9432 },
  { id: 'poi-patrol', name: 'Pasar Patrol Indramayu', district: 'Patrol', lat: -6.3121, lng: 107.9895 },
  { id: 'poi-karangampel', name: 'Pasar Karangampel', district: 'Karangampel', lat: -6.4622, lng: 108.4519 },
  { id: 'poi-losarang', name: 'Pertigaan Pantura Losarang', district: 'Losarang', lat: -6.4048, lng: 108.1654 },
  { id: 'poi-polindra', name: 'Politeknik Negeri Indramayu (Polindra)', district: 'Lohbener', lat: -6.4085, lng: 108.2815 },
  { id: 'poi-pertamina', name: 'RU VI Balongan Indramayu', district: 'Balongan', lat: -6.3765, lng: 108.3742 }
];

// Tarif Default jika Super Admin belum mengatur di system_settings
const DEFAULT_TARIFFS = {
  REANG_BIKE: { baseFare: 6000, perKm: 2500, minDistanceKm: 2, platformFee: 1000, commissionPct: 15 },
  REANG_CAR: { baseFare: 12000, perKm: 4500, minDistanceKm: 2, platformFee: 2000, commissionPct: 15 },
  REANG_CAR_XL: { baseFare: 16000, perKm: 5500, minDistanceKm: 2, platformFee: 2500, commissionPct: 15 },
  REANG_CAR_HEMAT: { baseFare: 10000, perKm: 4000, minDistanceKm: 2, platformFee: 1500, commissionPct: 12 },
  REANG_RAMAH: { baseFare: 12000, perKm: 4500, minDistanceKm: 2, platformFee: 1000, commissionPct: 10 },
  REANG_RENT: { baseFare: 75000, perKm: 0, minDistanceKm: 0, platformFee: 5000, commissionPct: 15 },
  REANG_FOOD: { baseFare: 6000, perKm: 2500, minDistanceKm: 2, platformFee: 1500, commissionPct: 15 },
  REANG_MART: { baseFare: 6000, perKm: 2500, minDistanceKm: 2, platformFee: 1500, commissionPct: 15 },
  REANG_JASTIP: { baseFare: 8000, perKm: 3000, minDistanceKm: 2, platformFee: 2000, commissionPct: 15 },
  REANG_EXPRESS: { baseFare: 7000, perKm: 2800, minDistanceKm: 2, platformFee: 1500, commissionPct: 15 },
  REANG_EXPRESS_CAR: { baseFare: 15000, perKm: 5000, minDistanceKm: 2, platformFee: 2500, commissionPct: 15 }
};

/**
 * Validasi apakah koordinat berada di dalam wilayah operasional Kabupaten Indramayu
 */
function isInsideIndramayu(lat, lng) {
  const numLat = Number(lat);
  const numLng = Number(lng);
  if (!Number.isFinite(numLat) || !Number.isFinite(numLng)) return false;

  return (
    numLat >= INDRAMAYU_BOUNDS.minLat &&
    numLat <= INDRAMAYU_BOUNDS.maxLat &&
    numLng >= INDRAMAYU_BOUNDS.minLng &&
    numLng <= INDRAMAYU_BOUNDS.maxLng
  );
}

/**
 * Menghitung jarak garis lurus Haversine (KM)
 */
function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371; // Radius bumi dalam KM
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * Estimasi jarak tempuh jalan raya Indramayu (faktor kelokan jalan 1.28x dari garis lurus)
 */
function estimateRoadDistanceKm(points = []) {
  if (!Array.isArray(points) || points.length < 2) return 0;

  let totalStraightKm = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const p1 = points[i];
    const p2 = points[i + 1];
    totalStraightKm += haversineKm(Number(p1.lat), Number(p1.lng), Number(p2.lat), Number(p2.lng));
  }

  const roadKm = totalStraightKm * 1.28;
  return Math.max(0.5, Number(roadKm.toFixed(2)));
}

/**
 * Menghitung rincian ongkos & komisi aplikasi berdasarkan aturan tarif
 */
function calculateServiceFare(serviceType, distanceKm, customTariffs = {}, options = {}) {
  const tariff = {
    ...(DEFAULT_TARIFFS[serviceType] || DEFAULT_TARIFFS.REANG_BIKE),
    ...(customTariffs[serviceType] || {})
  };

  const billableKm = Math.max(0, distanceKm - (tariff.minDistanceKm || 2));
  let deliveryFare = tariff.baseFare + Math.ceil(billableKm * tariff.perKm);

  // Bulatkan ke ratusan terdekat
  deliveryFare = Math.ceil(deliveryFare / 500) * 500;

  // Opsi pengiriman hemat diskon 15% ongkir
  if (options.deliveryMode === 'HEMAT') {
    deliveryFare = Math.max(tariff.baseFare, Math.floor((deliveryFare * 0.85) / 500) * 500);
  }

  // Opsi Self-Pickup (Ambil Sendiri di Resto) -> ongkir Rp 0
  if (options.deliveryMode === 'SELF_PICKUP') {
    deliveryFare = 0;
  }

  // Sewa Mobil per jam
  if (serviceType === 'REANG_RENT') {
    const hours = Math.max(1, Number(options.rentHours || 1));
    deliveryFare = tariff.baseFare * hours;
  }

  const platformFee = Number(tariff.platformFee || 1000);
  const commissionPct = Number(tariff.commissionPct || 15);
  const appCommission = Math.round((deliveryFare * commissionPct) / 100);
  const driverNetEarning = Math.max(0, deliveryFare - appCommission);

  return {
    distanceKm,
    deliveryFare,
    platformFee,
    commissionPct,
    appCommission,
    driverNetEarning
  };
}

/**
 * Pembulatan koordinat driver sebelum order diterima (Privacy Protection)
 */
function fuzzDriverCoord(lat, lng) {
  return {
    lat: Number(Number(lat).toFixed(3)),
    lng: Number(Number(lng).toFixed(3))
  };
}

module.exports = {
  INDRAMAYU_BOUNDS,
  INDRAMAYU_POIS,
  DEFAULT_TARIFFS,
  isInsideIndramayu,
  haversineKm,
  estimateRoadDistanceKm,
  calculateServiceFare,
  fuzzDriverCoord
};
