/**
 * Tarif & komisi semua layanan — satu sumber kebenaran server.
 * Tahap 4 menambah jastip (reangjastip), belanja (reangbelanja, daftar
 * kebutuhan bebas; beda dari reangmart katalog) dan paket (reangexpress)
 * dengan faktor ukuran/berat paket. Komisi per layanan dari settings.
 * Dipakai customer/ride-quote (estimasi) dan customer/order-create (snapshot),
 * supaya harga yang dilihat pelanggan = harga yang disimpan di order.
 * Harga dari HP tidak pernah dipercaya; semua dihitung ulang di sini.
 */
const { db } = require('../_lib/firebaseAdmin');
const { roadRoute } = require('./route-distance');

const DEFAULT_PRICING = {
  reangbike: { name: 'ReangBike (Ojek Motor)', baseFare: 6000, perKm: 2500, minFare: 8000 },
  reangcar: { name: 'ReangCar (Taksi Mobil)', baseFare: 12000, perKm: 4500, minFare: 15000 },
  reangfood: { name: 'ReangFood (Kuliner)', baseFare: 7000, perKm: 2500, minFare: 8000 },
  reangmart: { name: 'ReangMart (Belanja Harian)', baseFare: 7000, perKm: 2500, minFare: 8000 },
  reangjastip: { name: 'ReangJastip (Titip Beli)', baseFare: 8000, perKm: 3000, minFare: 10000 },
  reangbelanja: { name: 'ReangBelanja (Belanja Kebutuhan)', baseFare: 7000, perKm: 2500, minFare: 8000 },
  reangexpress: { name: 'ReangExpress (Kirim Paket)', baseFare: 7000, perKm: 2500, minFare: 8000 }
};

const DEFAULT_COMMISSION_PERCENT = 15;

// Alias pendek tahap 4 -> nama kanonis repo.
const SERVICE_ALIASES = {
  reangride: 'reangbike', motor: 'reangbike', bike: 'reangbike',
  mobil: 'reangcar', car: 'reangcar',
  jastip: 'reangjastip', titip: 'reangjastip',
  belanja: 'reangbelanja',
  paket: 'reangexpress', reangpaket: 'reangexpress', express: 'reangexpress'
};
// Kunci pendek di settings/pricing yang juga diterima per layanan kanonis.
const SETTINGS_KEYS = {
  reangjastip: ['reangjastip', 'jastip'],
  reangbelanja: ['reangbelanja', 'belanja'],
  reangexpress: ['reangexpress', 'paket', 'reangpaket']
};

function normalizeService(rawType) {
  const s = String(rawType || '').trim().toLowerCase();
  return SERVICE_ALIASES[s] || s;
}

/** Jenis ringkas tahap 4: 'jastip' | 'belanja' | 'paket' | null. */
function serviceKind(rawType) {
  const n = normalizeService(rawType);
  if (n === 'reangjastip') return 'jastip';
  if (n === 'reangbelanja') return 'belanja';
  if (n === 'reangexpress') return 'paket';
  return null;
}

// Faktor paket bawaan; bisa ditimpa settings/pricing reangexpress:
// { sizeFees:{kecil,sedang,besar}, weightFeePerKg, freeWeightKg }.
const DEFAULT_PACKAGE_FEES = {
  sizeFees: { kecil: 0, sedang: 3000, besar: 7000 },
  weightFeePerKg: 500,
  freeWeightKg: 5,
  maxWeightFee: 7500
};

function normalizePackageSize(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (['kecil', 'small', 's'].includes(s)) return 'kecil';
  if (['sedang', 'medium', 'm'].includes(s)) return 'sedang';
  if (['besar', 'large', 'l'].includes(s)) return 'besar';
  return '';
}

/** Surcharge paket dari ukuran + berat di atas jatah gratis. */
function packageSurchargeFor(size, weightKg, fees) {
  const f = fees || DEFAULT_PACKAGE_FEES;
  const sizeFee = Math.max(0, Number(f.sizeFees?.[size]) || 0);
  const overKg = Math.max(0, Math.ceil((Number(weightKg) || 0) - (Number(f.freeWeightKg) || 0)));
  const weightFee = Math.min(
    Math.max(0, Number(f.maxWeightFee ?? DEFAULT_PACKAGE_FEES.maxWeightFee)),
    overKg * Math.max(0, Number(f.weightFeePerKg) || 0)
  );
  return { sizeFee, weightFee, surcharge: sizeFee + weightFee };
}

function clampCommissionPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_COMMISSION_PERCENT;
  return Math.min(50, Math.max(0, n));
}

/** Koordinat valid: lat -90..90, lng -180..180, keduanya angka finite. */
function isValidCoord(lat, lng) {
  const la = Number(lat);
  const ln = Number(lng);
  return (
    lat !== null && lat !== undefined && lat !== '' &&
    lng !== null && lng !== undefined && lng !== '' &&
    Number.isFinite(la) && Number.isFinite(ln) &&
    la >= -90 && la <= 90 && ln >= -180 && ln <= 180
  );
}

/** Jarak garis lurus km (tanpa faktor jalan / batas min-max). */
function rawHaversineKm(lat1, lng1, lat2, lng2) {
  const la1 = Number(lat1), ln1 = Number(lng1), la2 = Number(lat2), ln2 = Number(lng2);
  if (![la1, ln1, la2, ln2].every(Number.isFinite)) return NaN;
  const R = 6371;
  const dLat = ((la2 - la1) * Math.PI) / 180;
  const dLng = ((ln2 - ln1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((la1 * Math.PI) / 180) * Math.cos((la2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Jarak tarif: sama persis dengan calcHaversineKm lama di order-create
 * (garis lurus x1.22 faktor jalan, min 1 km, max 120 km, 1 desimal).
 * Bedanya: koordinat tidak valid -> NaN (bukan diam-diam 2.0),
 * pemanggil wajib memvalidasi dulu dengan isValidCoord.
 */
function haversineKm(lat1, lng1, lat2, lng2) {
  const straightKm = rawHaversineKm(lat1, lng1, lat2, lng2);
  if (!Number.isFinite(straightKm)) return NaN;
  return Math.max(1.0, Math.min(120, Number((straightKm * 1.22).toFixed(1))));
}

/**
 * Tarif resmi satu layanan dari settings/pricing.
 * Struktur doc yang didukung (sama seperti order-create lama):
 *   { reangbike: {baseFare, perKm, minFare, commissionPercent?}, ...,
 *     commissionPercent?: number }          // komisi global
 * atau { rates: { reangbike: {...} }, commissionPercent?: number }
 * Komisi: per-layanan (cfg.commissionPercent) menang atas global,
 * default 15, selalu di-clamp 0-50.
 */
async function getRate(rawService) {
  const normalized = normalizeService(rawService);
  const baseCfg = DEFAULT_PRICING[normalized];
  if (!baseCfg) return null;

  let svcCfg = null;
  let globalCommission;
  try {
    const snap = await db.collection('settings').doc('pricing').get();
    if (snap.exists) {
      const d = snap.data() || {};
      const keys = SETTINGS_KEYS[normalized] || [normalized];
      for (const k of keys) {
        svcCfg = d[k] || d.rates?.[k] || null;
        if (svcCfg) break;
      }
      globalCommission = d.commissionPercent ?? d.rates?.commissionPercent;
    }
  } catch (_) {
    // settings tidak terbaca -> pakai default, order tetap jalan.
  }

  const commissionRaw = svcCfg?.commissionPercent ?? globalCommission;
  return {
    serviceType: normalized,
    normalizedType: normalized,
    name: baseCfg.name,
    baseFare: Math.max(3000, Number(svcCfg?.baseFare || baseCfg.baseFare)),
    perKm: Math.max(1000, Number(svcCfg?.perKm || baseCfg.perKm)),
    minFare: Math.max(5000, Number(svcCfg?.minFare || baseCfg.minFare)),
    commissionPercent: clampCommissionPercent(
      commissionRaw === undefined || commissionRaw === null
        ? DEFAULT_COMMISSION_PERCENT
        : commissionRaw
    ),
    // Faktor paket (hanya dipakai reangexpress; layanan lain mengabaikan).
    packageFees: {
      sizeFees: {
        kecil: Math.max(0, Number(svcCfg?.sizeFees?.kecil ?? DEFAULT_PACKAGE_FEES.sizeFees.kecil)),
        sedang: Math.max(0, Number(svcCfg?.sizeFees?.sedang ?? DEFAULT_PACKAGE_FEES.sizeFees.sedang)),
        besar: Math.max(0, Number(svcCfg?.sizeFees?.besar ?? DEFAULT_PACKAGE_FEES.sizeFees.besar))
      },
      weightFeePerKg: Math.max(0, Number(svcCfg?.weightFeePerKg ?? DEFAULT_PACKAGE_FEES.weightFeePerKg)),
      freeWeightKg: Math.max(0, Number(svcCfg?.freeWeightKg ?? DEFAULT_PACKAGE_FEES.freeWeightKg)),
      maxWeightFee: Math.max(0, Number(svcCfg?.maxWeightFee ?? DEFAULT_PACKAGE_FEES.maxWeightFee))
    }
  };
}

/** Komisi dari nominal tarif (deliveryFee), bukan dari total belanjaan. */
function commissionFor(amount, commissionPercent) {
  const fare = Math.max(0, Number(amount) || 0);
  const percent = clampCommissionPercent(commissionPercent);
  const commissionAmount = Math.round((fare * percent) / 100);
  return {
    commissionPercent: percent,
    commissionAmount,
    driverNet: Math.max(0, fare - commissionAmount)
  };
}

/**
 * Quote satu layanan. pickup/dropoff: {lat, lng} (sudah divalidasi pemanggil).
 * fare = max(minFare, bulat-500(baseFare + distanceKm * perKm)) — sama seperti lama.
 */
async function quote(rawService, pickup, dropoff, opts) {
  const rate = await getRate(rawService);
  if (!rate) return null;

  // Keputusan Yuti: jarak tarif mengikuti jalan, jangan tarik lurus.
  // Gagal rute -> lempar error; pemanggil tampilkan pesan jujur + coba lagi.
  const route = await roadRoute(rate.serviceType,
    { lat: Number(pickup?.lat), lng: Number(pickup?.lng) },
    { lat: Number(dropoff?.lat), lng: Number(dropoff?.lng) });
  const distanceKm = route.distanceKm;
  const baseFareAmount = Math.max(
    rate.minFare,
    Math.round((rate.baseFare + distanceKm * rate.perKm) / 500) * 500
  );
  // Paket: ongkir = tarif jarak + faktor ukuran/berat. Komisi tetap dari
  // ongkir penuh (bukan dari nilai barang titipan/belanjaan).
  let pkg = { sizeFee: 0, weightFee: 0, surcharge: 0 };
  if (rate.serviceType === 'reangexpress' && opts) {
    pkg = packageSurchargeFor(normalizePackageSize(opts.packageSize), opts.weightKg, rate.packageFees);
  }
  const fare = baseFareAmount + pkg.surcharge;
  const { commissionPercent, commissionAmount, driverNet } = commissionFor(fare, rate.commissionPercent);

  return {
    serviceType: rate.serviceType,
    serviceName: rate.name,
    distanceKm,
    routeDistanceKm: route.distanceKm,
    routeDurationMin: route.durationMin,
    routeSource: route.source,
    routeGeometry: route.geometry,
    fare,
    deliveryFee: fare,
    baseFare: rate.baseFare,
    perKm: rate.perKm,
    minFare: rate.minFare,
    packageSurcharge: pkg.surcharge,
    packageSizeFee: pkg.sizeFee,
    packageWeightFee: pkg.weightFee,
    commissionPercent,
    commissionAmount,
    driverNet,
    driverNetEarning: driverNet
  };
}

module.exports = {
  DEFAULT_PRICING,
  DEFAULT_COMMISSION_PERCENT,
  normalizeService,
  serviceKind,
  normalizePackageSize,
  packageSurchargeFor,
  DEFAULT_PACKAGE_FEES,
  clampCommissionPercent,
  isValidCoord,
  rawHaversineKm,
  haversineKm,
  calcHaversineKm: haversineKm,
  getRate,
  commissionFor,
  quote
};
