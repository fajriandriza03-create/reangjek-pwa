const { db } = require('../_lib/firebaseAdmin');
const { checkRateLimit } = require('../_lib/rateLimiter');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText
} = require('../_lib/responseHelper');

/**
 * Katalog publik pembeli ReangFood (tahap 2).
 *
 * GET /api/shared/catalog            -> daftar restoran yang sedang buka (maks 50),
 *                                       termasuk Lapak UMKM yang sedang mangkal
 * GET /api/shared/catalog?lapak=1    -> hanya Lapak UMKM yang sedang mangkal
 * GET /api/shared/catalog?menus=1    -> daftar toko + menu tersedia (seksi beranda/makanan)
 * GET /api/shared/catalog?restoId=ID -> detail restoran/lapak + menu + grup variasi terhubung
 *
 * Tanpa login: pembeli boleh lihat-lihat dulu, login baru wajib saat checkout.
 * Serializer sengaja daftar-putih (whitelist): ownerUid, nomor HP, email,
 * saldo, dan menuVariations mentah TIDAK pernah keluar dari endpoint ini.
 * Lapak UMKM: alamat rumah persis + titik dasar/rumah TIDAK keluar, hanya
 * wilayah dan titik mangkal yang sedang aktif. Lapak yang titiknya
 * kedaluwarsa / ditutup manual = tidak mangkal, isOpen:false, tidak bisa
 * dipesan. Lapak pending/suspended/rejected tidak ditampilkan sama sekali.
 * Query tanpa composite index: ambil secukupnya lalu saring di memori.
 */

const LIST_FETCH_LIMIT = 200; // diambil, disaring yang buka, lalu dipotong 50
const LIST_MAX = 50;
const MENU_MAX = 200;

function txt(value, max) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  // Nama/promo/alamat toko tidak boleh menyelipkan nomor HP ke katalog
  // publik (jalur transaksi di luar aplikasi).
  return sanitizeText(String(value), max)
    .replace(/(?:\+?62[\s.\-]?|0)8(?:[\s.\-]?\d){7,12}/g, '[disaring]');
}

function numOrNull(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (min != null && n < min) return null;
  if (max != null && n > max) return null;
  return n;
}

function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

function isBlockedStatus(status) {
  const s = String(status || '').trim().toLowerCase();
  return s === 'suspended' || s === 'rejected';
}

/** Resto/lapak yang jelas pending/ditolak tidak publik; field kosong
 *  pada resto lama tetap grandfather, lapak tidak (lihat isLapakPublic). */
function isPendingVerification(data) {
  const vs = String(data.verificationStatus || '').trim().toLowerCase();
  const st = String(data.status || '').trim().toLowerCase();
  return vs === 'pending' || vs === 'rejected' || st === 'pending';
}

/**
 * Foto menu yang boleh keluar: URL https pendek, atau foto kecil yang
 * sudah tersimpan sebagai data:image (jpeg/png/webp/gif) base64 maks
 * ~220 ribu karakter (batas simpan menu-crud) supaya foto yang sudah
 * diunggah tampil tanpa Cloudinary. SVG/data lain dibuang (rawan XSS),
 * data raksasa dibuang.
 */
const MAX_DATA_IMAGE_LENGTH = 220000;
function safeImageUrl(value) {
  if (typeof value !== 'string') return null;
  const url = value.trim();
  if (!url || /\s/.test(url)) return null;
  if (url.startsWith('data:')) {
    if (url.length > MAX_DATA_IMAGE_LENGTH) return null;
    return /^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(url) ? url : null;
  }
  if (url.length > 2048) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return null;
    return url;
  } catch (_) {
    return null;
  }
}

function serializeCategories(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw.slice(0, 30)) {
    const name = txt(item, 50);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
  }
  return out;
}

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

function isLapak(data) {
  return data.storeType === 'lapak_umkm';
}

/**
 * Lapak hanya publik setelah BENAR-BENAR terverifikasi:
 * verificationStatus harus persis 'verified'. Status 'active' saja
 * atau field kosong tidak cukup (lapak tidak memverifikasi dirinya
 * lewat field kosong/status yang ditulis sendiri).
 */
function isLapakPublic(data) {
  if (isBlockedStatus(data.status) || isBlockedStatus(data.verificationStatus)) return false;
  const st = String(data.status || '').trim().toLowerCase();
  const vs = String(data.verificationStatus || '').trim().toLowerCase();
  return vs === 'verified' && st !== 'pending';
}

/** Titik mangkal publik; kedaluwarsa/ditutup manual = null (tidak mangkal). */
function serializeMangkal(data, nowMs) {
  const m = data.mangkalActive;
  if (!m || typeof m !== 'object' || m.closedManually) return null;
  const expiresMs = timeMs(m.expiresAt);
  if (expiresMs == null || expiresMs <= nowMs) return null;
  const lat = numOrNull(m.lat, -90, 90);
  const lng = numOrNull(m.lng, -180, 180);
  if (lat == null || lng == null) return null;
  const startedMs = timeMs(m.startedAt);
  return {
    placeName: txt(m.placeName, 120),
    lat,
    lng,
    startedAt: startedMs == null ? null : new Date(startedMs).toISOString(),
    expiresAt: new Date(expiresMs).toISOString(),
    isActive: true
  };
}

function serializeResto(id, data, nowMs) {
  const rating = numOrNull(data.rating, 0, 5);
  const lapak = isLapak(data);
  const mangkal = lapak ? serializeMangkal(data, nowMs || Date.now()) : null;
  const region = txt(data.region || data.district, 80);
  const radius = numOrNull(data.deliveryRadiusKm, 1, 15);
  return {
    id,
    name: txt(data.name, 120) || (lapak ? 'Lapak UMKM' : 'Restoran'),
    storeType: lapak ? 'lapak_umkm' : (txt(data.storeType, 30) || 'food'),
    isLapakUmkm: lapak,
    lapakType: lapak ? (data.lapakType === 'rumahan' ? 'rumahan' : 'keliling') : null,
    // Lapak: hanya wilayah / nama tempat mangkal, alamat rumah persis tidak keluar.
    address: lapak
      ? (mangkal && mangkal.placeName ? mangkal.placeName : (region || 'Kabupaten Indramayu'))
      : txt(data.address, 250),
    region: lapak ? (region || 'Kabupaten Indramayu') : region,
    openHours: txt(data.openHours, 80),
    // Teks promo toko (resto/lapak) tampil ke pelanggan.
    promoText: txt(data.promoText, 120),
    rating: rating == null ? null : Math.round(rating * 10) / 10,
    // Lapak: titik publik hanya titik mangkal aktif, bukan titik rumah/dasar.
    lat: lapak ? (mangkal ? mangkal.lat : null) : numOrNull(data.lat, -90, 90),
    lng: lapak ? (mangkal ? mangkal.lng : null) : numOrNull(data.lng, -180, 180),
    categories: serializeCategories(data.menuCategories),
    // Radius antar lapak maks 5 km dari titik mangkal, ditandai di sini
    // walau profil lama menyimpan angka lebih besar.
    deliveryRadiusKm: lapak ? (radius == null ? 5 : Math.min(radius, 5)) : radius,
    mangkal,
    isMangkalActive: Boolean(mangkal),
    // Lapak bisa dipesan hanya saat mangkal aktif; jadwal saja tidak membuka.
    isOpen: lapak ? Boolean(mangkal) : data.isOpen !== false
  };
}

function serializeVariationGroups(rawGroups, linkedIds) {
  const groups = Array.isArray(rawGroups) ? rawGroups : [];
  const out = [];
  for (const group of groups.slice(0, 30)) {
    if (!group || typeof group !== 'object') continue;
    const varId = txt(group.varId, 60);
    if (!varId || !linkedIds.has(varId)) continue;

    const options = (Array.isArray(group.options) ? group.options : [])
      .slice(0, 30)
      .map((opt) => {
        if (!opt || typeof opt !== 'object') return null;
        const label = txt(opt.label, 50);
        if (!label) return null;
        const stockHabis = opt.stock != null && Number(opt.stock) <= 0;
        return {
          label,
          extraPrice: money(opt.extraPrice),
          // Stok persis urusan dapur; pembeli cukup tahu habis atau tidak.
          isAvailable: opt.isAvailable !== false && !stockHabis
        };
      })
      .filter(Boolean);
    if (!options.length) continue;

    // Samakan aturan dengan shared/menu-price.js supaya UI tidak menjanjikan
    // pilihan yang nanti ditolak server saat order dibuat.
    const required = Boolean(group.required);
    const minChoose = required
      ? Math.max(1, Math.floor(Number(group.minChoose || 1)) || 1)
      : Math.max(0, Math.floor(Number(group.minChoose || 0)) || 0);
    const rawMax = Math.floor(Number(group.maxChoose || (required ? 1 : options.length))) || options.length;
    const maxChoose = Math.max(minChoose, Math.min(rawMax, options.length));

    out.push({
      varId,
      groupName: txt(group.groupName, 60) || 'Pilihan',
      required,
      minChoose,
      maxChoose,
      options
    });
  }
  return out;
}

function serializeMenu(id, data, knownVarIds, storeOpen) {
  const price = money(data.price);
  const promo = money(data.promoPrice);
  const variationIds = (Array.isArray(data.variationIds) ? data.variationIds : [])
    .map((v) => txt(v, 60))
    .filter((v) => v && knownVarIds.has(v));
  return {
    menuId: id,
    name: txt(data.name, 100) || 'Menu',
    category: txt(data.category, 50),
    desc: txt(data.desc, 240),
    price,
    // Promo resto/lapak tampil ke pelanggan; hanya sah bila lebih
    // murah dari harga biasa (sama seperti menu-price).
    promoPrice: promo > 0 && promo < price ? promo : 0,
    isPromo: promo > 0 && promo < price,
    effectivePrice: promo > 0 && promo < price ? promo : price,
    imageUrl: safeImageUrl(data.imageUrl || data.photoUrl),
    // Toko tutup / lapak tidak mangkal (kedaluwarsa): menu ditandai
    // tidak tersedia, tidak bisa dipesan dari katalog.
    isAvailable: storeOpen !== false && data.isAvailable !== false,
    variationIds: [...new Set(variationIds)]
  };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') {
    return methodNotAllowed(res, ['GET']);
  }

  // Publik tanpa login, jadi batasnya per IP.
  if (!checkRateLimit(req, res, { prefix: 'shared_catalog', maxRequests: 60, windowMs: 60000 })) {
    return;
  }

  try {
    // Cache CDN sebentar: katalog tidak berubah tiap detik, hemat bacaan Firestore.
    try {
      res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=60');
    } catch (_) {}

    let restoId = '';
    let lapakOnly = false;
    const params = (typeof req.url === 'string' && req.url.includes('?'))
      ? new URLSearchParams(req.url.split('?')[1]) : null;
    if (req.query && typeof req.query.restoId === 'string') {
      restoId = req.query.restoId;
    } else if (params) {
      restoId = params.get('restoId') || '';
    }
    const lapakParam = (req.query && req.query.lapak != null)
      ? String(req.query.lapak) : (params ? params.get('lapak') : null);
    lapakOnly = lapakParam === '1' || lapakParam === 'true';
    restoId = sanitizeText(restoId, 80);
    const nowMs = Date.now();

    // --- Daftar restoran yang buka ---
    if (!restoId) {
      const snap = await db.collection('resto_profiles').limit(LIST_FETCH_LIMIT).get();
      const restaurants = [];
      snap.forEach((doc) => {
        if (restaurants.length >= LIST_MAX) return;
        const data = doc.data() || {};
        if (isBlockedStatus(data.status)) return;
        if (lapakOnly && !isLapak(data)) return;
        if (isLapak(data)) {
          // Lapak pending tidak publik; yang tidak mangkal tidak masuk daftar buka.
          if (!isLapakPublic(data)) return;
          const serialized = serializeResto(doc.id, data, nowMs);
          if (!serialized.isOpen) return;
          restaurants.push(serialized);
          return;
        }
        if (data.isOpen === false) return;
        if (isPendingVerification(data)) return;
        restaurants.push(serializeResto(doc.id, data, nowMs));
      });
      restaurants.sort((a, b) => a.name.localeCompare(b.name, 'id'));
      const menusParam = (req.query && req.query.menus != null)
        ? String(req.query.menus) : (params ? params.get('menus') : null);
      if (menusParam === '1' || menusParam === 'true') {
        const openIds = new Map(restaurants.map((r) => [r.id, r]));
        const menuSnap = await db.collection('menus').limit(200).get();
        const menus = [];
        menuSnap.forEach((doc) => {
          const d = doc.data() || {};
          const resto = openIds.get(d.restoId);
          if (!resto || d.isAvailable === false) return;
          const m = serializeMenu(doc.id, d, new Set(), true);
          menus.push({ ...m, restoId: d.restoId, storeName: resto.name, isLapakUmkm: resto.isLapakUmkm });
        });
        return sendSuccess(res, { restaurants, menus: menus.slice(0, 100) }, 'Katalog berhasil dimuat.');
      }
      return sendSuccess(res, { restaurants }, 'Daftar restoran berhasil dimuat.');
    }

    // --- Detail satu restoran ---
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(restoId)) {
      return sendError(res, 'Restoran tidak ditemukan.', 404, 'RESTO_NOT_FOUND');
    }
    const restoSnap = await db.collection('resto_profiles').doc(restoId).get();
    if (!restoSnap.exists) {
      return sendError(res, 'Restoran tidak ditemukan.', 404, 'RESTO_NOT_FOUND');
    }
    const restoData = restoSnap.data() || {};
    // Restoran ditangguhkan/ditolak tidak ditampilkan sama sekali.
    // Restoran tutup biasa tetap dikembalikan (isOpen:false) supaya halaman
    // bisa menjelaskan, bukan error membingungkan.
    if (isBlockedStatus(restoData.status)) {
      return sendError(res, 'Restoran tidak ditemukan.', 404, 'RESTO_NOT_FOUND');
    }
    // Lapak belum terverifikasi tidak ditampilkan sama sekali; lapak
    // terverifikasi tapi tidak mangkal tetap dikembalikan isOpen:false.
    if (isLapak(restoData) && !isLapakPublic(restoData)) {
      return sendError(res, 'Restoran tidak ditemukan.', 404, 'RESTO_NOT_FOUND');
    }
    if (!isLapak(restoData) && isPendingVerification(restoData)) {
      return sendError(res, 'Restoran tidak ditemukan.', 404, 'RESTO_NOT_FOUND');
    }
    const restaurant = serializeResto(restoSnap.id, restoData, nowMs);

    const menuSnap = await db.collection('menus')
      .where('restoId', '==', restoId)
      .limit(MENU_MAX)
      .get();
    const rawMenus = [];
    const linkedIds = new Set();
    menuSnap.forEach((doc) => {
      const data = doc.data() || {};
      rawMenus.push({ id: doc.id, data });
      (Array.isArray(data.variationIds) ? data.variationIds : []).forEach((v) => {
        const varId = txt(v, 60);
        if (varId) linkedIds.add(varId);
      });
    });

    const variationGroups = serializeVariationGroups(restoData.menuVariations, linkedIds);
    const knownVarIds = new Set(variationGroups.map((g) => g.varId));
    const menus = rawMenus
      .map((m) => serializeMenu(m.id, m.data, knownVarIds, restaurant.isOpen))
      .sort((a, b) =>
        (a.category || '').localeCompare(b.category || '', 'id') ||
        a.name.localeCompare(b.name, 'id'));

    return sendSuccess(res, {
      restaurant,
      menus,
      variationGroups
    }, 'Menu restoran berhasil dimuat.');
  } catch (err) {
    console.error('shared/catalog:', err && err.message);
    return sendError(res, 'Katalog gagal dimuat. Coba lagi sebentar.', 500, 'CATALOG_ERROR');
  }
};
