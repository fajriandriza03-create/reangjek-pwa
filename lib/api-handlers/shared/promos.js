const { db } = require('../_lib/firebaseAdmin');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');

/**
 * GET /api/shared/promos — promo aktif untuk konsumen (publik, tanpa login).
 * Sumber sama dengan validasi kupon order-create: promos/vouchers/coupons.
 * Hanya field pajangan yang keluar; promo kedaluwarsa/belum mulai/kuota
 * habis tidak ditampilkan. Kode promo memang untuk dipakai konsumen.
 */
const COLLECTIONS = ['promos', 'vouchers', 'coupons'];

function toMs(v) {
  if (!v) return null;
  if (typeof v.toDate === 'function') return v.toDate().getTime();
  if (typeof v === 'number') return v;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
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
