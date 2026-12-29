const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');

/**
 * GET /api/shared/promos — promo aktif untuk konsumen (publik, tanpa login).
 * Sumber sama dengan validasi kupon order-create: promos/vouchers/coupons.
 * Hanya field pajangan yang keluar; promo kedaluwarsa/belum mulai/kuota
 * habis tidak ditampilkan. Kode promo memang untuk dipakai konsumen.
 *
 * Pemakaian kupon (reservePromoInTransaction): batas pakai ditegakkan
 * ATOMIK di dalam transaksi yang sama dengan pembuatan order, jadi kupon
 * batas 1 tidak bisa dipakai banyak order bersamaan. Diskon dicatat
 * ditanggung platform (discountBearer/platformDiscountAmount di order,
 * platformDiscountTotal di dokumen promo) kecuali dokumen promo sendiri
 * mencatat penanggung lain. Pembatalan order mengembalikan kuota lewat
 * releasePromoInTransaction.
 *
 * Catatan penyambungan: order-create/order-cancel BUKAN file bagian ini;
 * keduanya harus memanggil helper di bawah di dalam transaksi ordernya
 * (lihat laporan). Selama belum disambungkan, increment lama best-effort
 * di order-create masih yang berjalan.
 */
const COLLECTIONS = ['promos', 'vouchers', 'coupons'];

function toMs(v) {
  if (!v) return null;
  if (typeof v.toDate === 'function') return v.toDate().getTime();
  if (typeof v === 'number') return v;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

function normalizeCouponCode(rawCode) {
  return sanitizeText(rawCode || '', 30).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
}

function couponError(message) {
  const e = new Error(message);
  e.code = 'INVALID_COUPON';
  return e;
}

/** Murni: hitung diskon dari dokumen promo segar. */
function discountOf(promo, subtotalAmount) {
  const subtotal = Math.max(0, Number(subtotalAmount) || 0);
  const val = Math.max(0, Number(promo.discountValue != null ? promo.discountValue : (promo.amount || 0)));
  let discount;
  if (promo.discountType === 'percent' || promo.type === 'percent') {
    discount = Math.round((subtotal * Math.min(100, val)) / 100);
    const maxDisc = Number(promo.maxDiscount || 0);
    if (maxDisc > 0) discount = Math.min(discount, maxDisc);
  } else {
    discount = val;
  }
  return Math.min(Math.max(0, Math.round(discount)), subtotal);
}

/** Murni: validasi dokumen promo; throw INVALID_COUPON bila tidak sah. */
function validatePromoDoc(promo, { subtotalAmount, serviceType, restoId, now = Date.now() }) {
  if (!promo || promo.isActive === false) {
    throw couponError('Kode kupon tidak ditemukan atau sudah tidak aktif.');
  }
  const starts = toMs(promo.startsAt);
  if (starts && now < starts) throw couponError('Kode kupon belum mulai berlaku.');
  const expires = toMs(promo.expiresAt);
  if (expires && now > expires) throw couponError('Kode kupon sudah kadaluarsa.');
  const usageLimit = promo.usageLimit != null ? Number(promo.usageLimit) : null;
  if (usageLimit !== null && Number.isFinite(usageLimit) &&
      Number(promo.usedCount || 0) >= usageLimit) {
    throw couponError('Kode kupon sudah mencapai batas pemakaian.');
  }
  if (promo.serviceType && promo.serviceType !== 'all' &&
      serviceType && promo.serviceType !== serviceType) {
    throw couponError('Kode kupon tidak berlaku untuk layanan ini.');
  }
  if (promo.restoId && String(promo.restoId) !== String(restoId || '')) {
    throw couponError('Kode kupon hanya berlaku di toko yang membuat promo ini.');
  }
  const minOrder = Number(promo.minOrder || promo.minTransaction || 0);
  if (Number(subtotalAmount || 0) < minOrder) {
    throw couponError(`Minimal transaksi kupon ini Rp ${minOrder.toLocaleString('id-ID')}.`);
  }
}

function discountBearerOf(promo) {
  const bearer = sanitizeText((promo || {}).discountBearer || (promo || {}).fundedBy || '', 30);
  return bearer || 'platform';
}

/**
 * Pakai kupon secara atomik DI DALAM transaksi pemanggil (pembuatan
 * order). Semua baca dilakukan sebelum tulis; bila kupon habis/tidak
 * sah, throw INVALID_COUPON dan transaksi pemanggil batal seluruhnya —
 * order tidak tercipta dan kuota tidak berkurang.
 *
 * opts: { code, subtotalAmount, serviceType, restoId, orderId, customerId }
 * Balik: { applied:false, discount:0, code:'' } bila tanpa kode, atau
 * { applied:true, discount, code, promoCollection, promoId,
 *   discountBearer, platformDiscountAmount } untuk ditulis ke order.
 */
async function reservePromoInTransaction(tx, dbInst, fieldValue, opts = {}) {
  const code = normalizeCouponCode(opts.code);
  if (!code) return { applied: false, discount: 0, code: '' };

  let promoRef = null;
  let promoDoc = null;
  let promoCollection = '';
  for (const colName of COLLECTIONS) {
    const snap = await tx.get(
      dbInst.collection(colName).where('code', '==', code).limit(1));
    if (snap && !snap.empty) {
      promoRef = snap.docs[0].ref;
      promoDoc = { id: snap.docs[0].id, ...(snap.docs[0].data() || {}) };
      promoCollection = colName;
      break;
    }
  }
  if (!promoDoc) throw couponError('Kode kupon tidak ditemukan atau sudah tidak aktif.');

  validatePromoDoc(promoDoc, opts);
  const discount = discountOf(promoDoc, opts.subtotalAmount);
  const bearer = discountBearerOf(promoDoc);
  const platformDiscountAmount = bearer === 'platform' ? discount : 0;

  tx.update(promoRef, {
    usedCount: fieldValue.increment(1),
    discountBearer: bearer,
    platformDiscountTotal: fieldValue.increment(platformDiscountAmount),
    ...(opts.orderId ? { lastOrderId: String(opts.orderId) } : {}),
    ...(opts.customerId ? { lastUsedBy: String(opts.customerId) } : {}),
    lastUsedAt: fieldValue.serverTimestamp()
  });

  return {
    applied: true,
    discount,
    code,
    promoCollection,
    promoId: promoDoc.id,
    discountBearer: bearer,
    platformDiscountAmount
  };
}

/**
 * Kembalikan kuota kupon saat order batal, di dalam transaksi
 * pembatalan. Tidak pernah membuat usedCount negatif.
 * opts: { promoCollection, promoId, discountAmount, discountBearer }
 */
async function releasePromoInTransaction(tx, dbInst, fieldValue, opts = {}) {
  const col = COLLECTIONS.includes(opts.promoCollection) ? opts.promoCollection : '';
  const id = sanitizeText(opts.promoId || '', 120);
  if (!col || !id) return { released: false };
  const ref = dbInst.collection(col).doc(id);
  const snap = await tx.get(ref);
  if (!snap.exists) return { released: false };
  const promo = snap.data() || {};
  const discount = Math.max(0, Math.round(Number(opts.discountAmount) || 0));
  const bearer = sanitizeText(opts.discountBearer || discountBearerOf(promo), 30);
  const platformBack = bearer === 'platform'
    ? Math.min(discount, Math.max(0, Number(promo.platformDiscountTotal || 0)))
    : 0;
  tx.update(ref, {
    usedCount: Math.max(0, Number(promo.usedCount || 0) - 1),
    platformDiscountTotal: Math.max(0, Number(promo.platformDiscountTotal || 0) - platformBack),
    lastReleasedAt: fieldValue.serverTimestamp()
  });
  return { released: true };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  if (!checkRateLimit(req, res, { prefix: 'shared_promos', maxRequests: 60, windowMs: 60000 })) return;
  try {
    try { res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=60'); } catch (_) {}
    const now = Date.now();
    const snaps = await Promise.all(COLLECTIONS.map((c) => db.collection(c).limit(100).get()));
    const promos = [];
    snaps.forEach((snap) => snap.forEach((doc) => {
      const d = doc.data() || {};
      if (d.isActive === false) return;
      const starts = toMs(d.startsAt); const expires = toMs(d.expiresAt);
      if (starts && starts > now) return;
      if (expires && expires <= now) return;
      if (d.usageLimit != null && Number(d.usedCount || 0) >= Number(d.usageLimit)) return;
      const code = sanitizeText(d.code || '', 30);
      if (!code) return;
      promos.push({
        id: doc.id, code,
        name: sanitizeText(d.name || d.title || '', 100),
        discountType: (d.discountType === 'percent' || d.type === 'percent') ? 'percent' : 'fixed',
        discountValue: Number(d.discountValue != null ? d.discountValue : (d.amount || 0)),
        maxDiscount: Number(d.maxDiscount || 0),
        minOrder: Number(d.minOrder != null ? d.minOrder : (d.minTransaction || 0)),
        serviceType: sanitizeText(d.serviceType || 'all', 30),
        restoId: sanitizeText(d.restoId || '', 80),
        storeName: sanitizeText(d.storeName || '', 80),
        discountBearer: discountBearerOf(d),
        expiresAt: expires ? new Date(expires).toISOString() : null
      });
    }));
    promos.sort((a, b) => String(a.expiresAt || '9999').localeCompare(String(b.expiresAt || '9999')));
    return sendSuccess(res, { promos: promos.slice(0, 50) });
  } catch (err) {
    console.error('[shared/promos]', err && err.message);
    return sendError(res, 'Promo gagal dimuat. Coba lagi sebentar.', 500, 'PROMOS_ERROR');
  }
};
module.exports.reservePromoInTransaction = reservePromoInTransaction;
module.exports.releasePromoInTransaction = releasePromoInTransaction;
module.exports.validatePromoDoc = validatePromoDoc;
module.exports.discountOf = discountOf;
module.exports.discountBearerOf = discountBearerOf;
module.exports.normalizeCouponCode = normalizeCouponCode;
module.exports.COLLECTIONS = COLLECTIONS;
// Diekspor supaya pemanggil transaksi memakai FieldValue yang sama.
module.exports.FieldValue = FieldValue;
