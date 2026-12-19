const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendError, sanitizeText } = require('../_lib/responseHelper');
const { logActivity } = require('../shared/activity-log');

/**
 * Penjaga bersama semua endpoint super admin.
 * Hanya role super_admin. Mengembalikan authCtx bila lolos, null bila ditolak
 * (respons error sudah dikirim).
 */
async function requireSuperAdmin(req, res) {
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return null;
  if (!requireRole(authCtx, res, ['super_admin'])) return null;
  if (!checkRateLimit(req, res, { prefix: 'admin', maxRequests: 90, windowMs: 60000, uid: authCtx.uid })) {
    return null;
  }
  return authCtx;
}

/**
 * Catat aksi tulis admin ke koleksi admin_logs.
 * Tanpa data sensitif: hanya siapa, aksi, target, dan ringkasan aman.
 */
async function writeAdminLog(authCtx, action, targetType, targetId, summary) {
  try {
    await db.collection('admin_logs').add({
      actorUid: authCtx.uid,
      actorEmail: sanitizeText(authCtx.email || '', 120),
      action: sanitizeText(action, 60),
      targetType: sanitizeText(targetType, 40),
      targetId: sanitizeText(String(targetId || ''), 80),
      summary: sanitizeText(summary || '', 300),
      createdAt: FieldValue.serverTimestamp()
    });
  } catch (err) {
    console.error('[ADMIN_LOG_ERROR]', err);
  }
  // Cermin ke log aktivitas lengkap agar tindakan pemilik/admin
  // muncul juga di garis waktu per orang. Fail-open di dalam logActivity.
  await logActivity(
    { uid: authCtx.uid, email: authCtx.email, name: authCtx.user && authCtx.user.name, role: (authCtx.user && authCtx.user.role) || 'super_admin' },
    action, summary, { targetType, targetId }
  );
}

function tsToIso(value) {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value.toDate().toISOString();
  if (value._seconds) return new Date(value._seconds * 1000).toISOString();
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

function fail(res, err, logLabel) {
  console.error(logLabel, err);
  return sendError(res, 'Terjadi kesalahan pada server. Silakan coba lagi.', 500, 'INTERNAL_ERROR');
}

module.exports = { requireSuperAdmin, writeAdminLog, tsToIso, fail };
