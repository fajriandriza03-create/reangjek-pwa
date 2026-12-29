const { sendSuccess, methodNotAllowed } = require('../_lib/responseHelper');
const {
  db, requireOps, fail, parseLimit, sanitizeText, cleanName, scrubText, tsToIso
} = require('./_shared');

/**
 * GET /api/ops/activity?limit=50
 * Aktivitas operasional terakhir, baca-saja.
 * Ringkasan dikirim versi bersih (nominal/nomor/tautan dibuang) supaya
 * alasan aksi ops terlihat; ringkasan mentah tidak pernah keluar.
 * Tanpa email, metadata, isi chat, dan koordinat.
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const authCtx = await requireOps(req, res);
  if (!authCtx) return;

  try {
    const limit = parseLimit((req.query || {}).limit, 50, 100);
    const snap = await db.collection('activity_logs')
      .orderBy('createdAt', 'desc').limit(limit).get();
    const activities = snap.docs.map((doc) => {
      const d = doc.data() || {};
      return {
        id: doc.id,
        actorName: cleanName(d.actorName),
        actorRole: sanitizeText(d.actorRole || '', 30),
        action: sanitizeText(d.action || '', 60),
        targetType: sanitizeText(d.targetType || '', 40),
        summary: scrubText(d.summary || '', 200),
        createdAt: tsToIso(d.createdAt)
      };
    });
    return sendSuccess(res, {
      activities,
      count: activities.length,
      generatedAt: new Date().toISOString()
    });
  } catch (err) {
    return fail(res, err, '[OPS_ACTIVITY_ERROR]');
  }
};
