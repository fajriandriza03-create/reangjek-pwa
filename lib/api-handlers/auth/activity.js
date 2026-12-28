const { db } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendSuccess, sendError, methodNotAllowed } = require('../_lib/responseHelper');

/** GET /api/auth/activity — riwayat aktivitas akun sendiri (baca saja). */
module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!checkRateLimit(req, res, { prefix: 'auth_activity', maxRequests: 30, windowMs: 60000, uid: authCtx.uid })) return;
  try {
    const snap = await db.collection('activity_logs')
      .where('actorUid', '==', authCtx.uid).limit(50).get();
    const activities = snap.docs.map((d) => {
      const a = d.data() || {};
      return {
        id: d.id, action: a.action || '', summary: a.summary || '',
        createdAt: a.createdAt && a.createdAt._seconds
          ? new Date(a.createdAt._seconds * 1000).toISOString() : null
      };
    }).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return sendSuccess(res, { activities });
  } catch (err) {
    console.error('[auth/activity]', err && err.message);
    return sendError(res, 'Riwayat aktivitas gagal dimuat.', 500, 'ACTIVITY_ERROR');
  }
};
