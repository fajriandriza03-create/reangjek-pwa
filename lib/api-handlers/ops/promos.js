const { sendSuccess, methodNotAllowed } = require('../_lib/responseHelper');
const {
  db, requireOps, fail, parseLimit, sanitizeText, scrubText, tsToIso, sortByNewest
} = require('./_shared');

/**
 * GET /api/ops/promos?limit=50
 * Promo yang berjalan untuk dipantau Admin Operasional, baca-saja.
 * Nilai diskon dan syarat nominal tidak dikirim (wilayah uang Super
 * Admin); cukup kode, nama, layanan, masa berlaku, dan jumlah pemakaian.
 * Membuat/mengubah/menghentikan promo tetap khusus Super Admin.
 */
const COLLECTIONS = ['promos', 'vouchers', 'coupons'];

function mapPromo(collection, doc) {
  const d = doc.data() || {};
  return {
    id: doc.id,
    collection,
    code: sanitizeText(d.code || '', 30),
    name: scrubText(d.name || d.title || '', 80),
    serviceType: sanitizeText(d.serviceType || 'all', 30),
    isActive: d.isActive !== false,
    startsAt: tsToIso(d.startsAt),
    expiresAt: tsToIso(d.expiresAt),
    usageLimit: d.usageLimit != null && Number.isFinite(Number(d.usageLimit))
      ? Number(d.usageLimit) : null,
    usedCount: Number(d.usedCount || 0),
    createdAt: tsToIso(d.createdAt)
  };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const authCtx = await requireOps(req, res);
  if (!authCtx) return;

  try {
    const limit = parseLimit((req.query || {}).limit, 50, 100);
    const snaps = await Promise.all(
      COLLECTIONS.map((col) => db.collection(col).limit(100).get())
    );
    const promos = [];
    snaps.forEach((snap, i) => {
      snap.docs.forEach((doc) => promos.push(mapPromo(COLLECTIONS[i], doc)));
    });
    return sendSuccess(res, {
      promos: sortByNewest(promos).slice(0, limit),
      count: Math.min(promos.length, limit),
      generatedAt: new Date().toISOString()
    });
  } catch (err) {
    return fail(res, err, '[OPS_PROMOS_ERROR]');
  }
};
