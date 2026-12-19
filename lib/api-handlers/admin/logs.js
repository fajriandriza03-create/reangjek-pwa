const { db } = require('../_lib/firebaseAdmin');
const { sendSuccess, methodNotAllowed } = require('../_lib/responseHelper');
const { requireSuperAdmin, tsToIso, fail } = require('./_shared');

/**
 * GET /api/admin/logs?limit=30 — riwayat aksi admin terbaru.
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    let limit = Number(req.query?.limit || 30);
    if (!Number.isFinite(limit)) limit = 30;
    limit = Math.max(1, Math.min(100, Math.floor(limit)));

    const snap = await db.collection('admin_logs').orderBy('createdAt', 'desc').limit(limit).get();
    const logs = snap.docs.map((doc) => {
      const d = doc.data() || {};
      return {
        id: doc.id,
        actorEmail: d.actorEmail || '',
        action: d.action || '',
        targetType: d.targetType || '',
        targetId: d.targetId || '',
        summary: d.summary || '',
        createdAt: tsToIso(d.createdAt)
      };
    });
    return sendSuccess(res, { logs, count: logs.length });
  } catch (err) {
    return fail(res, err, '[ADMIN_LOGS_ERROR]');
  }
};
