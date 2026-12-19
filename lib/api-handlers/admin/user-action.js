const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { VALID_ROLES } = require('../_middleware/roleGuard');
const { requireSuperAdmin, writeAdminLog, fail } = require('./_shared');

/**
 * POST /api/admin/user-action
 * { uid, action: 'suspend' | 'activate' | 'set_role', role? }
 * Super admin tidak bisa men-suspend atau mengubah role dirinya sendiri.
 * Setiap aksi tercatat di admin_logs.
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    const body = req.body || {};
    const uid = sanitizeText(body.uid || '', 80);
    const action = sanitizeText(body.action || '', 30);
    if (!uid) return sendError(res, 'UID pengguna wajib diisi.', 400, 'BAD_REQUEST');
    if (uid === authCtx.uid) {
      return sendError(res, 'Anda tidak bisa mengubah akun Anda sendiri dari panel ini.', 400, 'SELF_ACTION_FORBIDDEN');
    }

    const userRef = db.collection('users').doc(uid);
    const snap = await userRef.get();
    if (!snap.exists) return sendError(res, 'Pengguna tidak ditemukan.', 404, 'NOT_FOUND');
    const target = snap.data() || {};

    let updates;
    let summary;
    if (action === 'suspend') {
      updates = { status: 'suspended' };
      summary = `Suspend akun ${target.email || uid} (role ${target.role || '-'})`;
    } else if (action === 'activate') {
      updates = { status: 'active' };
      summary = `Aktifkan kembali akun ${target.email || uid} (role ${target.role || '-'})`;
    } else if (action === 'set_role') {
      const role = sanitizeText(body.role || '', 30);
      if (!VALID_ROLES.includes(role)) {
        return sendError(res, 'Role tidak dikenal.', 400, 'INVALID_ROLE');
      }
      updates = { role };
      summary = `Ubah role ${target.email || uid}: ${target.role || '-'} -> ${role}`;
    } else {
      return sendError(res, 'Aksi tidak dikenali.', 400, 'UNKNOWN_ACTION');
    }

    updates.updatedAt = FieldValue.serverTimestamp();
    await userRef.update(updates);
    await writeAdminLog(authCtx, `user_${action}`, 'user', uid, summary);

    const { updatedAt, ...rest } = updates;
    return sendSuccess(res, { uid, ...rest }, 'Berhasil diperbarui.');
  } catch (err) {
    return fail(res, err, '[ADMIN_USER_ACTION_ERROR]');
  }
};
