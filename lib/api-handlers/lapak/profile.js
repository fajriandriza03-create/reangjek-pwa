const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { isInsideIndramayu } = require('../_lib/geoIndramayu');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText,
  sanitizeNumber
} = require('../_lib/responseHelper');
const { logActivity } = require('../shared/activity-log');

/**
 * Profil Lapak UMKM (keputusan Yuti 2026-12-29).
 *
 * GET  /api/lapak/profile -> profil lapak sendiri (super_admin boleh
 *      ?ownerUid= untuk lihat-lihat; admin_ops TIDAK punya akses ke sini).
 * POST /api/lapak/profile -> action:
 *      REGISTER_LAPAK      daftar sendiri (customer login Google/email),
 *                          status pending verifikasi super admin.
 *      ADMIN_CREATE_LAPAK  hanya super_admin membuatkan profil pending
 *                          terhubung ownerUid pemilik (kendali tetap pemilik;
 *                          admin_ops tidak bisa).
 *      START_MANGKAL       Mulai Mangkal: tempat + titik + jam tutup.
 *                          Menang atas jadwal; titik kedaluwarsa sendiri.
 *      STOP_MANGKAL        Tutup Lapak sekarang (menang atas jadwal).
 *      EXTEND_MANGKAL      perpanjang titik aktif (+menit).
 *      UPDATE_SCHEDULE     jam mangkal per hari, bisa diubah kapan saja.
 *      UPDATE_PROFILE      nama/wilayah/radius dalam batas.
 *
 * Data: koleksi resto_profiles yang sama dengan resto, dibedakan
 * storeType:'lapak_umkm', lapakType:'keliling'|'rumahan',
 * commissionPercent:8 (resto 15), deliveryRadiusKm:5 (batas atas
 * deliveryRadiusMaxKm diatur super_admin), mangkalSchedule per hari,
 * mangkalActive {placeName,lat,lng,startedAt,expiresAt,closedManually}.
 * Menu/pesanan/keuangan memakai endpoint resto yang sudah ada
 * (menus + menuVariations utuh, variasi tidak dihilangkan).
 *
 * Keamanan: konstruksi whitelist — dokumen identitas (KTP/SIM/foto),
 * nomor HP mentah, saldo, dan field istimewa (komisi/status/ownerUid)
 * tidak pernah disimpan dari input pemilik. Alamat rumah persis lapak
 * rumahan hanya ada di profil privat ini; katalog publik hanya
 * mengeluarkan wilayah + titik mangkal yang sedang aktif.
 */

const LAPAK_COMMISSION_PERCENT = 8;
const DEFAULT_RADIUS_KM = 5;
const MIN_RADIUS_KM = 1;
const SUPER_ADMIN_MAX_RADIUS_KM = 15;
const MAX_MANGKAL_MS = 18 * 60 * 60 * 1000; // satu sesi mangkal maks 18 jam
const MIN_MANGKAL_MS = 10 * 60 * 1000;
const DAYS = ['senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu', 'minggu'];
const DAY_ALIASES = {
  mon: 'senin', monday: 'senin', '1': 'senin',
  tue: 'selasa', tuesday: 'selasa', '2': 'selasa',
  wed: 'rabu', wednesday: 'rabu', '3': 'rabu',
  thu: 'kamis', thursday: 'kamis', '4': 'kamis',
  fri: 'jumat', friday: 'jumat', '5': 'jumat',
  sat: 'sabtu', saturday: 'sabtu', '6': 'sabtu',
  sun: 'minggu', sunday: 'minggu', '0': 'minggu', '7': 'minggu'
};

function timeMs(value) {
  if (value == null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === 'object') {
    if (typeof value.toDate === 'function') {
      const t = value.toDate().getTime();
      return Number.isFinite(t) ? t : null;
    }
    if (Number.isFinite(value._seconds)) return value._seconds * 1000;
    if (Number.isFinite(value.seconds)) return value.seconds * 1000;
  }
  return null;
}

function isMangkalActive(profile, nowMs) {
  const m = profile && profile.mangkalActive;
  if (!m || typeof m !== 'object' || m.closedManually) return false;
  const expires = timeMs(m.expiresAt);
  return expires != null && expires > nowMs;
}

/** Foto lapak: data URL gambar kecil hasil kompres di HP, atau URL https. */
function cleanPhotoUrl(value) {
  if (typeof value !== 'string') return null;
  const url = value.trim();
  if (!url) return '';
  if (url.length > 200000 || /\s/.test(url)) return null;
  if (/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(url)) return url;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && url.length <= 2048 ? url : null;
  } catch (_) {
    return null;
  }
}

function clampRadius(value, maxKm) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(MIN_RADIUS_KM, Math.min(maxKm, Math.round(n * 10) / 10));
}

function serializeOwn(id, data, nowMs) {
  const m = data.mangkalActive && typeof data.mangkalActive === 'object'
    ? data.mangkalActive : null;
  return {
    restoId: id,
    lapakId: id,
    ownerUid: data.ownerUid || '',
    name: data.name || '',
    category: data.category || '',
    storeType: 'lapak_umkm',
    isLapakUmkm: true,
    lapakType: data.lapakType === 'rumahan' ? 'rumahan' : 'keliling',
    commissionPercent: Number.isFinite(Number(data.commissionPercent))
      ? Number(data.commissionPercent) : LAPAK_COMMISSION_PERCENT,
    // Radius antar efektif maks 5 km dari titik mangkal (ditegakkan
    // juga di order-create), apa pun batas profil lama.
    deliveryRadiusKm: Math.min(DEFAULT_RADIUS_KM,
      clampRadius(data.deliveryRadiusKm, SUPER_ADMIN_MAX_RADIUS_KM) || DEFAULT_RADIUS_KM),
    deliveryRadiusMaxKm: clampRadius(data.deliveryRadiusMaxKm, SUPER_ADMIN_MAX_RADIUS_KM) || DEFAULT_RADIUS_KM,
    photoUrl: typeof data.photoUrl === 'string' ? data.photoUrl : '',
    region: data.region || data.district || '',
    district: data.district || data.region || '',
    // Alamat persis hanya untuk pemilik/super_admin di endpoint privat ini.
    address: data.address || '',
    lat: Number.isFinite(Number(data.lat)) ? Number(data.lat) : null,
    lng: Number.isFinite(Number(data.lng)) ? Number(data.lng) : null,
    status: data.status || 'pending',
    verificationStatus: data.verificationStatus || data.status || 'pending',
    registeredVia: data.registeredVia || 'self',
    isOpen: isMangkalActive(data, nowMs),
    busyMode: Boolean(data.busyMode),
    openHours: data.openHours || '',
    promoText: data.promoText || '',
    rating: Number.isFinite(Number(data.rating)) ? Number(data.rating) : null,
    // Saldo bersih non-tunai (komisi 8% sudah dipotong server saat
    // order selesai) siap ditarik lewat resto/store-finance.
    balance: Number(data.balance || 0),
    withdrawableBalance: Number(data.balance || 0),
    // Utang komisi order tunai: uang menu tunai sudah di tangan lapak
    // lewat driver, komisi 8% belum dipotong saldo.
    commissionDueBalance: Number(data.commissionDueBalance || 0),
    menuCategories: Array.isArray(data.menuCategories) ? data.menuCategories : [],
    mangkalSchedule: data.mangkalSchedule && typeof data.mangkalSchedule === 'object'
      ? data.mangkalSchedule : {},
    mangkalActive: m ? {
      placeName: m.placeName || '',
      lat: Number.isFinite(Number(m.lat)) ? Number(m.lat) : null,
      lng: Number.isFinite(Number(m.lng)) ? Number(m.lng) : null,
      startedAt: m.startedAt || null,
      expiresAt: m.expiresAt || null,
      closedManually: Boolean(m.closedManually),
      isActive: isMangkalActive(data, nowMs)
    } : null,
    createdAt: data.createdAt || null,
    updatedAt: data.updatedAt || null
  };
}

async function findProfileByOwner(ownerUid) {
  const snap = await db.collection('resto_profiles')
    .where('ownerUid', '==', ownerUid).limit(1).get();
  if (snap.empty) return null;
  return { ref: snap.docs[0].ref, id: snap.docs[0].id, data: snap.docs[0].data() || {} };
}

/**
 * Buat profil lapak + peran pemilik atomik. ID dokumen deterministik
 * dari ownerUid membuat pendaftaran ganda (ketuk dua kali / balapan
 * daftar sendiri vs didaftarkan admin) tidak membuat dua profil dan
 * dua saldo. Profil lama ber-ID acak tetap ditemukan lewat
 * findProfileByOwner sebelum ini dipanggil.
 * Mengembalikan { ref, created } — created:false bila sudah ada.
 */
async function createLapakProfileAtomic(ownerUid, profile, extra) {
  const ref = db.collection('resto_profiles').doc('lapak_' + ownerUid);
  let created = false;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) return;
    tx.set(ref, { restoId: ref.id, ...profile, ...(extra || {}) });
    tx.set(db.collection('users').doc(ownerUid), {
      role: 'lapak_umkm',
      verificationStatus: 'pending',
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    created = true;
  });
  return { ref, created };
}

function validClock(value) {
  const s = sanitizeText(String(value || ''), 5);
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : null;
}

function cleanScheduleDay(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const isLibur = raw.isLibur === true || raw.libur === true || raw.closed === true;
  const day = { isLibur };
  if (!isLibur) {
    const open = validClock(raw.open || raw.buka || raw.openTime);
    const close = validClock(raw.close || raw.tutup || raw.closeTime);
    if (!open || !close || open === close) return null;
    day.open = open;
    day.close = close; // close < open berarti lewat tengah malam
  }
  const placeName = sanitizeText(raw.placeName || raw.tempat || '', 120);
  if (placeName) day.placeName = placeName;
  if (raw.lat !== undefined && raw.lng !== undefined) {
    const lat = Number(raw.lat);
    const lng = Number(raw.lng);
    if (!isInsideIndramayu(lat, lng)) return null;
    day.lat = lat;
    day.lng = lng;
  }
  return day;
}

/** Jadwal dari body: objek per hari, atau satu hari {day, open, close, isLibur}. */
function parseSchedule(body) {
  const raw = body.mangkalSchedule || body.schedule;
  const out = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const key of Object.keys(raw)) {
      const dayName = DAYS.includes(key.toLowerCase())
        ? key.toLowerCase() : DAY_ALIASES[String(key).toLowerCase()];
      if (!dayName) return { error: `Hari "${sanitizeText(key, 20)}" tidak dikenal.` };
      const day = cleanScheduleDay(raw[key]);
      if (!day) return { error: `Jadwal hari ${dayName} tidak valid. Jam format HH:MM dan titik harus di Indramayu.` };
      out[dayName] = day;
    }
    return { schedule: out };
  }
  if (body.day) {
    const dayName = DAYS.includes(String(body.day).toLowerCase())
      ? String(body.day).toLowerCase() : DAY_ALIASES[String(body.day).toLowerCase()];
    if (!dayName) return { error: 'Hari tidak dikenal.' };
    const day = cleanScheduleDay(body);
    if (!day) return { error: `Jadwal hari ${dayName} tidak valid. Jam format HH:MM dan titik harus di Indramayu.` };
    out[dayName] = day;
    return { schedule: out };
  }
  return { schedule: null };
}

/** Jam tutup "HH:MM" WIB hari ini; kalau sudah lewat, maksudnya besok. */
function wibClockToMs(clock, nowMs) {
  const [h, m] = clock.split(':').map(Number);
  const wibNow = new Date(nowMs + 7 * 60 * 60 * 1000);
  let target = Date.UTC(wibNow.getUTCFullYear(), wibNow.getUTCMonth(),
    wibNow.getUTCDate(), h - 7, m, 0, 0);
  if (target <= nowMs + MIN_MANGKAL_MS) target += 24 * 60 * 60 * 1000;
  return target;
}

function parseBasePoint(body) {
  if (body.lat === undefined && body.lng === undefined) return { lat: null, lng: null };
  const lat = Number(body.lat);
  const lng = Number(body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !isInsideIndramayu(lat, lng)) {
    return { error: 'Titik lokasi harus berada di wilayah Kabupaten Indramayu.' };
  }
  return { lat, lng };
}

function buildNewProfile(ownerUid, body, registeredVia, overrides) {
  const name = sanitizeText(body.name || body.lapakName || '', 80);
  if (name.length < 3) return { error: 'Nama lapak minimal 3 huruf.' };
  const lapakType = sanitizeText(body.lapakType || 'keliling', 20).toLowerCase();
  if (!['keliling', 'rumahan'].includes(lapakType)) {
    return { error: 'Jenis lapak harus keliling atau rumahan.' };
  }
  const point = parseBasePoint(body);
  if (point.error) return point;
  const photoUrl = body.photoUrl === undefined ? '' : cleanPhotoUrl(body.photoUrl);
  if (photoUrl === null) return { error: 'Foto lapak tidak valid atau terlalu besar.' };
  const parsed = parseSchedule(body);
  if (parsed.error) return parsed;

  const radiusMax = (overrides && overrides.deliveryRadiusMaxKm) || DEFAULT_RADIUS_KM;
  const radius = clampRadius(
    body.deliveryRadiusKm != null ? body.deliveryRadiusKm : DEFAULT_RADIUS_KM,
    Math.min(radiusMax, DEFAULT_RADIUS_KM));
  const profile = {
    ownerUid,
    name,
    category: sanitizeText(body.category || 'Lapak UMKM', 50),
    storeType: 'lapak_umkm',
    lapakType,
    commissionPercent: overrides && Number.isFinite(overrides.commissionPercent)
      ? overrides.commissionPercent : LAPAK_COMMISSION_PERCENT,
    deliveryRadiusKm: radius || DEFAULT_RADIUS_KM,
    deliveryRadiusMaxKm: radiusMax,
    region: sanitizeText(body.region || body.district || body.wilayah || '', 80),
    district: sanitizeText(body.district || body.region || body.wilayah || '', 80),
    // Privat: tidak pernah keluar di katalog publik untuk lapak.
    address: sanitizeText(body.address || '', 180),
    photoUrl,
    lat: point.lat,
    lng: point.lng,
    isOpen: false,
    busyMode: false,
    openHours: '',
    promoText: '',
    balance: 0,
    commissionDueBalance: 0,
    rating: null,
    ratingCount: 0,
    menuCategories: [],
    menuVariations: [],
    mangkalSchedule: parsed.schedule || {},
    mangkalActive: null,
    status: 'pending',
    verificationStatus: 'pending',
    registeredVia,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  };
  return { profile };
}

module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;

  if (!checkRateLimit(req, res, { prefix: 'lapak_profile', maxRequests: 40, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  const nowMs = Date.now();
  const role = authCtx.user.role;

  if (req.method === 'GET') {
    if (!requireRole(authCtx, res, ['lapak_umkm', 'super_admin'])) return;
    const queryOwner = sanitizeText((req.query && req.query.ownerUid) || '', 128);
    const ownerUid = role === 'super_admin' && queryOwner ? queryOwner : authCtx.uid;
    const found = await findProfileByOwner(ownerUid);
    if (!found || found.data.storeType !== 'lapak_umkm') {
      return sendError(res, 'Profil Lapak UMKM belum ditemukan. Daftarkan lapak dulu.', 404, 'LAPAK_NOT_FOUND');
    }
    const lapak = serializeOwn(found.id, found.data, nowMs);
    return sendSuccess(res, { lapak, profile: lapak }, 'Profil Lapak UMKM dimuat.');
  }

  const body = req.body || {};
  const action = sanitizeText(body.action || '', 40).toUpperCase();

  // --- Daftar sendiri: customer yang sudah login (Google/email) ---
  if (action === 'REGISTER_LAPAK') {
    if (!['customer', 'lapak_umkm'].includes(role)) {
      return sendError(res, 'Akun ini sudah punya peran lain. Lapak UMKM memakai akun pembeli/pemilik lapak.', 403, 'ROLE_NOT_ALLOWED');
    }
    const existing = await findProfileByOwner(authCtx.uid);
    if (existing) {
      if (existing.data.storeType === 'lapak_umkm') {
        const lapak = serializeOwn(existing.id, existing.data, nowMs);
        return sendSuccess(res, {
          lapak, profile: lapak, alreadyRegistered: true,
          role: 'lapak_umkm', redirectUrl: '/lapak-umkm'
        }, 'Lapak Anda sudah terdaftar.');
      }
      return sendError(res, 'Akun ini sudah terdaftar sebagai resto/toko.', 409, 'ALREADY_MERCHANT');
    }
    const built = buildNewProfile(authCtx.uid, body, 'self');
    if (built.error) return sendError(res, built.error, 400, 'INVALID_LAPAK');
    const { ref, created } = await createLapakProfileAtomic(
      authCtx.uid, built.profile);
    if (!created) {
      const again = await findProfileByOwner(authCtx.uid);
      if (again && again.data.storeType === 'lapak_umkm') {
        const lapak = serializeOwn(again.id, again.data, nowMs);
        return sendSuccess(res, {
          lapak, profile: lapak, alreadyRegistered: true,
          role: 'lapak_umkm', redirectUrl: '/lapak-umkm'
        }, 'Lapak Anda sudah terdaftar.');
      }
      return sendError(res, 'Akun ini sudah terdaftar sebagai resto/toko.', 409, 'ALREADY_MERCHANT');
    }
    await logActivity(authCtx, 'lapak_registered',
      `Mendaftarkan Lapak UMKM "${built.profile.name}", menunggu verifikasi super admin.`,
      { targetType: 'lapak', targetId: ref.id });
    const lapak = serializeOwn(ref.id, built.profile, nowMs);
    return sendSuccess(res, {
      lapak, profile: lapak, role: 'lapak_umkm',
      verificationStatus: 'pending', redirectUrl: '/lapak-umkm'
    }, 'Pendaftaran Lapak UMKM diterima. Lapak aktif setelah diverifikasi super admin.', 201);
  }

  // --- Didaftarkan admin: hanya super_admin, kendali tetap pemilik ---
  if (action === 'ADMIN_CREATE_LAPAK') {
    if (role !== 'super_admin') {
      return sendError(res, 'Hanya super admin yang bisa mendaftarkan lapak untuk pemilik.', 403, 'SUPER_ADMIN_ONLY');
    }
    const ownerUid = sanitizeText(body.ownerUid || '', 128);
    if (!ownerUid) return sendError(res, 'ownerUid pemilik wajib disertakan.', 400, 'MISSING_OWNER_UID');
    const ownerSnap = await db.collection('users').doc(ownerUid).get();
    if (!ownerSnap.exists) {
      return sendError(res, 'Akun pemilik tidak ditemukan. Pemilik harus login dulu (Google/email).', 404, 'OWNER_NOT_FOUND');
    }
    const ownerRole = (ownerSnap.data() || {}).role;
    if (!['customer', 'lapak_umkm', undefined, null, ''].includes(ownerRole)) {
      return sendError(res, 'Akun pemilik sudah punya peran lain.', 409, 'OWNER_ROLE_CONFLICT');
    }
    const existing = await findProfileByOwner(ownerUid);
    if (existing) {
      return sendError(res, existing.data.storeType === 'lapak_umkm'
        ? 'Pemilik ini sudah punya Lapak UMKM.'
        : 'Pemilik ini sudah terdaftar sebagai resto/toko.', 409, 'LAPAK_ALREADY_EXISTS');
    }
    const overrides = {};
    if (body.commissionPercent != null) {
      const c = sanitizeNumber(body.commissionPercent, LAPAK_COMMISSION_PERCENT);
      if (!Number.isFinite(c) || c < 0 || c > 30) {
        return sendError(res, 'Komisi harus 0-30 persen.', 400, 'INVALID_COMMISSION');
      }
      overrides.commissionPercent = c;
    }
    if (body.deliveryRadiusMaxKm != null || body.deliveryRadiusKm != null) {
      const maxKm = clampRadius(
        body.deliveryRadiusMaxKm != null ? body.deliveryRadiusMaxKm : body.deliveryRadiusKm,
        SUPER_ADMIN_MAX_RADIUS_KM);
      overrides.deliveryRadiusMaxKm = Math.max(DEFAULT_RADIUS_KM, maxKm || DEFAULT_RADIUS_KM);
    }
    const built = buildNewProfile(ownerUid, body, 'admin', overrides);
    if (built.error) return sendError(res, built.error, 400, 'INVALID_LAPAK');
    const { ref, created } = await createLapakProfileAtomic(
      ownerUid, built.profile, { createdByAdminUid: authCtx.uid });
    if (!created) {
      return sendError(res, 'Pemilik ini sudah punya Lapak UMKM.', 409, 'LAPAK_ALREADY_EXISTS');
    }
    await logActivity(authCtx, 'lapak_admin_created',
      `Super admin mendaftarkan Lapak UMKM "${built.profile.name}" untuk pemilik, menunggu verifikasi.`,
      { targetType: 'lapak', targetId: ref.id, metadata: { ownerUid } });
    const lapak = serializeOwn(ref.id, built.profile, nowMs);
    return sendSuccess(res, { lapak, profile: lapak, verificationStatus: 'pending' },
      'Lapak UMKM dibuat untuk pemilik, status menunggu verifikasi. Kendali lapak ada di pemilik.', 201);
  }

  // --- Aksi pemilik lapak (super_admin hanya UPDATE_PROFILE radius/komisi) ---
  const ownerActions = ['START_MANGKAL', 'STOP_MANGKAL', 'EXTEND_MANGKAL', 'UPDATE_SCHEDULE', 'UPDATE_PROFILE'];
  if (!ownerActions.includes(action)) {
    return sendError(res, 'Aksi Lapak UMKM tidak valid.', 400, 'INVALID_ACTION');
  }
  if (action === 'UPDATE_PROFILE') {
    if (!requireRole(authCtx, res, ['lapak_umkm', 'super_admin'])) return;
  } else if (role !== 'lapak_umkm') {
    // Mangkal/jadwal adalah kendali pemilik; admin tidak mengoperasikan lapak.
    return sendError(res, 'Hanya pemilik lapak yang bisa mengatur mangkal dan jadwal.', 403, 'OWNER_ONLY');
  }

  const targetOwnerUid = role === 'super_admin'
    ? sanitizeText(body.ownerUid || '', 128) : authCtx.uid;
  if (!targetOwnerUid) {
    return sendError(res, 'ownerUid pemilik wajib disertakan.', 400, 'MISSING_OWNER_UID');
  }
  const found = await findProfileByOwner(targetOwnerUid);
  if (!found || found.data.storeType !== 'lapak_umkm') {
    return sendError(res, 'Profil Lapak UMKM belum ditemukan. Daftarkan lapak dulu.', 404, 'LAPAK_NOT_FOUND');
  }
  const profile = found.data;

  if (action === 'START_MANGKAL') {
    // Terverifikasi harus eksplisit: profil aktif/verified ATAU akun
    // pemilik verified oleh super admin. Field kosong tidak cukup —
    // lapak tidak memverifikasi dirinya sendiri dengan mulai mangkal.
    const profileVerified = profile.verificationStatus === 'verified' ||
      profile.status === 'active';
    const ownerVerified = authCtx.user.verificationStatus === 'verified';
    if ((!profileVerified && !ownerVerified) ||
        ['rejected', 'suspended'].includes(profile.status) ||
        authCtx.user.verificationStatus === 'rejected') {
      return sendError(res, 'Lapak Anda belum terverifikasi super admin.', 403, 'LAPAK_NOT_VERIFIED');
    }
    const placeName = sanitizeText(body.placeName || body.tempat || '', 120);
    if (placeName.length < 2) {
      return sendError(res, 'Nama tempat mangkal wajib diisi.', 400, 'INVALID_PLACE');
    }
    const lat = Number(body.lat);
    const lng = Number(body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !isInsideIndramayu(lat, lng)) {
      return sendError(res, 'Titik mangkal harus berada di wilayah Kabupaten Indramayu.', 400, 'OUTSIDE_INDRAMAYU');
    }
    let expiresMs = timeMs(body.expiresAt || body.closeAt);
    if (expiresMs == null && body.durationMinutes != null) {
      const mins = Math.floor(sanitizeNumber(body.durationMinutes, 0));
      if (mins > 0) expiresMs = nowMs + mins * 60 * 1000;
    }
    if (expiresMs == null && (body.closeTime || body.tutupJam)) {
      const clock = validClock(body.closeTime || body.tutupJam);
      if (!clock) return sendError(res, 'Jam tutup format HH:MM.', 400, 'INVALID_CLOSE_TIME');
      expiresMs = wibClockToMs(clock, nowMs);
    }
    if (expiresMs == null) {
      return sendError(res, 'Jam tutup mangkal wajib diisi (closeTime HH:MM, expiresAt, atau durationMinutes).', 400, 'MISSING_CLOSE_TIME');
    }
    if (expiresMs < nowMs + MIN_MANGKAL_MS) {
      return sendError(res, 'Jam tutup terlalu dekat. Minimal mangkal 10 menit.', 400, 'CLOSE_TIME_TOO_SOON');
    }
    if (expiresMs > nowMs + MAX_MANGKAL_MS) {
      return sendError(res, 'Satu sesi mangkal maksimal 18 jam.', 400, 'MANGKAL_TOO_LONG');
    }
    const mangkalActive = {
      placeName,
      lat,
      lng,
      startedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresMs).toISOString(),
      closedManually: false
    };
    await found.ref.update({
      mangkalActive,
      isOpen: true,
      // Persetujuan super admin tercatat di users.verificationStatus;
      // mulai mangkal pertama menyelaraskan status profil jadi aktif.
      status: 'active',
      verificationStatus: 'verified',
      updatedAt: FieldValue.serverTimestamp()
    });
    await logActivity(authCtx, 'lapak_mangkal_started',
      `Mulai mangkal di ${placeName} sampai ${mangkalActive.expiresAt}.`,
      { targetType: 'lapak', targetId: found.id });
    const lapak = serializeOwn(found.id,
      { ...profile, mangkalActive, status: 'active', verificationStatus: 'verified' }, nowMs);
    return sendSuccess(res, { lapak, profile: lapak, mangkalActive: lapak.mangkalActive },
      'Lapak mulai mangkal. Pembeli bisa memesan sampai jam tutup.');
  }

  if (action === 'STOP_MANGKAL') {
    const prev = profile.mangkalActive && typeof profile.mangkalActive === 'object'
      ? profile.mangkalActive : null;
    const mangkalActive = prev
      ? { ...prev, closedManually: true, closedAt: new Date(nowMs).toISOString() }
      : null;
    await found.ref.update({
      mangkalActive,
      isOpen: false,
      updatedAt: FieldValue.serverTimestamp()
    });
    await logActivity(authCtx, 'lapak_mangkal_stopped', 'Menutup lapak (Tutup Lapak).',
      { targetType: 'lapak', targetId: found.id });
    const lapak = serializeOwn(found.id, { ...profile, mangkalActive }, nowMs);
    return sendSuccess(res, { lapak, profile: lapak }, 'Lapak ditutup. Jadwal tidak membuka lapak sendiri.');
  }

  if (action === 'EXTEND_MANGKAL') {
    if (!isMangkalActive(profile, nowMs)) {
      return sendError(res, 'Lapak sedang tidak mangkal. Mulai Mangkal dulu.', 400, 'NOT_MANGKAL');
    }
    const minutes = Math.floor(sanitizeNumber(
      body.minutes != null ? body.minutes : body.addMinutes, 0));
    if (minutes < 5 || minutes > 240) {
      return sendError(res, 'Perpanjangan 5-240 menit sekali tambah.', 400, 'INVALID_EXTEND');
    }
    const startedMs = timeMs(profile.mangkalActive.startedAt) || nowMs;
    const nextExpires = timeMs(profile.mangkalActive.expiresAt) + minutes * 60 * 1000;
    if (nextExpires > startedMs + MAX_MANGKAL_MS) {
      return sendError(res, 'Satu sesi mangkal maksimal 18 jam.', 400, 'MANGKAL_TOO_LONG');
    }
    const mangkalActive = {
      ...profile.mangkalActive,
      expiresAt: new Date(nextExpires).toISOString(),
      closedManually: false
    };
    await found.ref.update({ mangkalActive, updatedAt: FieldValue.serverTimestamp() });
    await logActivity(authCtx, 'lapak_mangkal_extended',
      `Memperpanjang mangkal ${minutes} menit.`,
      { targetType: 'lapak', targetId: found.id });
    const lapak = serializeOwn(found.id, { ...profile, mangkalActive }, nowMs);
    return sendSuccess(res, { lapak, profile: lapak, mangkalActive: lapak.mangkalActive },
      'Jam tutup mangkal diperpanjang.');
  }

  if (action === 'UPDATE_SCHEDULE') {
    const parsed = parseSchedule(body);
    if (parsed.error) return sendError(res, parsed.error, 400, 'INVALID_SCHEDULE');
    if (!parsed.schedule || !Object.keys(parsed.schedule).length) {
      return sendError(res, 'Jadwal mangkal wajib disertakan.', 400, 'MISSING_SCHEDULE');
    }
    const mangkalSchedule = {
      ...(profile.mangkalSchedule && typeof profile.mangkalSchedule === 'object'
        ? profile.mangkalSchedule : {}),
      ...parsed.schedule
    };
    await found.ref.update({ mangkalSchedule, updatedAt: FieldValue.serverTimestamp() });
    await logActivity(authCtx, 'lapak_schedule_updated', 'Mengubah jadwal mangkal.',
      { targetType: 'lapak', targetId: found.id });
    const lapak = serializeOwn(found.id, { ...profile, mangkalSchedule }, nowMs);
    return sendSuccess(res, { lapak, profile: lapak, mangkalSchedule },
      'Jadwal mangkal disimpan. Mulai/Tutup Lapak tetap menang atas jadwal.');
  }

  // UPDATE_PROFILE
  const isSuper = role === 'super_admin';
  const privileged = ['commissionPercent', 'deliveryRadiusMaxKm', 'status',
    'verificationStatus', 'storeType', 'balance', 'commissionDueBalance',
    'mangkalActive', 'isOpen', 'ownerUid'];
  if (!isSuper && privileged.some((k) => body[k] !== undefined)) {
    return sendError(res, 'Komisi, batas radius, dan status verifikasi hanya diatur super admin.', 403, 'FORBIDDEN_FIELD');
  }
  const updates = { updatedAt: FieldValue.serverTimestamp() };
  // Nama/wilayah/alamat kendali pemilik; super_admin hanya radius + komisi.
  if (!isSuper) {
    if (body.name !== undefined) {
      const name = sanitizeText(body.name, 80);
      if (name.length < 3) return sendError(res, 'Nama lapak minimal 3 huruf.', 400, 'INVALID_NAME');
      updates.name = name;
    }
    if (body.category !== undefined) updates.category = sanitizeText(body.category, 50);
    if (body.lapakType !== undefined) {
      const lapakType = sanitizeText(body.lapakType, 20).toLowerCase();
      if (!['keliling', 'rumahan'].includes(lapakType)) {
        return sendError(res, 'Jenis lapak harus keliling atau rumahan.', 400, 'INVALID_LAPAK_TYPE');
      }
      updates.lapakType = lapakType;
    }
    if (body.region !== undefined || body.district !== undefined || body.wilayah !== undefined) {
      const region = sanitizeText(body.region || body.district || body.wilayah || '', 80);
      updates.region = region;
      updates.district = region;
    }
    if (body.address !== undefined) updates.address = sanitizeText(body.address, 180);
    if (body.promoText !== undefined) updates.promoText = sanitizeText(body.promoText, 120);
    if (body.photoUrl !== undefined) {
      const photoUrl = cleanPhotoUrl(body.photoUrl);
      if (photoUrl === null) {
        return sendError(res, 'Foto lapak tidak valid atau terlalu besar.', 400, 'INVALID_PHOTO');
      }
      updates.photoUrl = photoUrl;
    }
    if (body.lat !== undefined || body.lng !== undefined) {
      const point = parseBasePoint(body);
      if (point.error) return sendError(res, point.error, 400, 'OUTSIDE_INDRAMAYU');
      updates.lat = point.lat;
      updates.lng = point.lng;
    }
  }
  let radiusMax = clampRadius(profile.deliveryRadiusMaxKm, SUPER_ADMIN_MAX_RADIUS_KM)
    || DEFAULT_RADIUS_KM;
  if (isSuper && body.deliveryRadiusMaxKm !== undefined) {
    radiusMax = clampRadius(body.deliveryRadiusMaxKm, SUPER_ADMIN_MAX_RADIUS_KM) || radiusMax;
    updates.deliveryRadiusMaxKm = radiusMax;
  }
  if (body.deliveryRadiusKm !== undefined) {
    const radius = clampRadius(body.deliveryRadiusKm, isSuper ? SUPER_ADMIN_MAX_RADIUS_KM : radiusMax);
    if (radius == null) return sendError(res, 'Radius antar tidak valid.', 400, 'INVALID_RADIUS');
    if (isSuper && body.deliveryRadiusMaxKm === undefined && radius > radiusMax) {
      radiusMax = radius;
      updates.deliveryRadiusMaxKm = radius;
    }
    // Radius antar efektif maks 5 km dari titik mangkal.
    updates.deliveryRadiusKm = Math.min(radius, radiusMax, DEFAULT_RADIUS_KM);
  }
  if (isSuper && body.commissionPercent !== undefined) {
    const c = sanitizeNumber(body.commissionPercent, LAPAK_COMMISSION_PERCENT);
    if (!Number.isFinite(c) || c < 0 || c > 30) {
      return sendError(res, 'Komisi harus 0-30 persen.', 400, 'INVALID_COMMISSION');
    }
    updates.commissionPercent = c;
  }
  await found.ref.update(updates);
  await logActivity(authCtx, 'lapak_profile_updated',
    isSuper ? 'Super admin mengubah pengaturan Lapak UMKM (radius/komisi).'
      : 'Mengubah profil Lapak UMKM.',
    { targetType: 'lapak', targetId: found.id });
  const lapak = serializeOwn(found.id, { ...profile, ...updates }, nowMs);
  return sendSuccess(res, { lapak, profile: lapak }, 'Profil lapak disimpan.');
};
