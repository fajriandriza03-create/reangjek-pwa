const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole, VALID_ROLES } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText,
  getClientIp
} = require('../_lib/responseHelper');

/**
 * Manajemen RBAC 5 Role, Penunjukan Admin Operasional, & Suspend/Aktivasi Akun
 * GET  /api/super-admin/user-rbac?role=&q= -> Daftar user terdaftar
 * POST /api/super-admin/user-rbac         -> Ubah role atau status user (atau pre-assign email Admin Ops)
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'sa_rbac', maxRequests: 50, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  if (req.method === 'GET') {
    const roleFilter = sanitizeText(req.query.role || '', 30);
    const searchQ = sanitizeText(req.query.q || '', 80).toLowerCase();

    let queryRef = db.collection('users').orderBy('createdAt', 'desc').limit(100);
    if (roleFilter && VALID_ROLES.includes(roleFilter)) {
      queryRef = db.collection('users').where('role', '==', roleFilter).limit(100);
    }

    const snap = await queryRef.get();
    let users = snap.docs.map((doc) => doc.data());

    if (searchQ) {
      users = users.filter(
        (u) =>
          (u.name || '').toLowerCase().includes(searchQ) ||
          (u.email || '').toLowerCase().includes(searchQ) ||
          (u.phone || '').includes(searchQ)
      );
    }

    return sendSuccess(res, { users });
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const action = body.action;
    const ip = getClientIp(req);

    // Tambah/Assign Role berdasarkan Email (bahkan jika user sudah pernah login)
    if (action === 'ASSIGN_BY_EMAIL') {
      const email = sanitizeText(body.email || '', 120).toLowerCase();
      const targetRole = sanitizeText(body.role || '', 30);

      if (!email || !email.includes('@')) {
        return sendError(res, 'Format email tidak valid.', 400, 'INVALID_EMAIL');
      }
      if (!VALID_ROLES.includes(targetRole)) {
        return sendError(res, 'Role tujuan tidak valid.', 400, 'INVALID_ROLE');
      }
      if (email === authCtx.email && targetRole !== 'super_admin') {
        return sendError(res, 'Anda tidak dapat menurunkan role Super Admin milik sendiri.', 400, 'SELF_DEMOTE_BLOCKED');
      }

      const userSnap = await db.collection('users').where('email', '==', email).limit(1).get();
      if (userSnap.empty) {
        return sendError(
          res,
          'Email tersebut belum pernah masuk (login Google) ke aplikasi ReangJek. Minta pengguna login sekali terlebih dahulu.',
          404,
          'USER_NOT_FOUND'
        );
      }

      const targetDoc = userSnap.docs[0];
      await targetDoc.ref.update({
        role: targetRole,
        status: 'active',
        updatedAt: FieldValue.serverTimestamp()
      });

      await db.collection('audit_logs').add({
        actorUid: authCtx.uid,
        action: 'CHANGE_USER_ROLE',
        target: `${email} -> ${targetRole}`,
        ip,
        timestamp: FieldValue.serverTimestamp()
      });

      return sendSuccess(res, { uid: targetDoc.id, email, role: targetRole }, `Role ${email} berhasil diubah menjadi ${targetRole}.`);
    }

    // Ubah Role atau Status Akun berdasarkan UID
    if (action === 'UPDATE_USER') {
      const targetUid = sanitizeText(body.targetUid || '', 120);
      if (!targetUid) {
        return sendError(res, 'UID pengguna wajib disertakan.', 400, 'MISSING_UID');
      }
      if (targetUid === authCtx.uid) {
        return sendError(res, 'Tidak dapat mengubah status/role akun sendiri.', 400, 'SELF_UPDATE_BLOCKED');
      }

      const userRef = db.collection('users').doc(targetUid);
      const userSnap = await userRef.get();
      if (!userSnap.exists) {
        return sendError(res, 'Akun pengguna tidak ditemukan.', 404, 'USER_NOT_FOUND');
      }

      const updates = { updatedAt: FieldValue.serverTimestamp() };
      const logNotes = [];

      if (body.role && VALID_ROLES.includes(body.role)) {
        updates.role = body.role;
        logNotes.push(`role=${body.role}`);
      }

      if (body.status && ['active', 'suspended'].includes(body.status)) {
        updates.status = body.status;
        logNotes.push(`status=${body.status}`);
      }

      await userRef.update(updates);

      await db.collection('audit_logs').add({
        actorUid: authCtx.uid,
        action: 'UPDATE_USER_ACCESS',
        target: `${userSnap.data().email} (${logNotes.join(', ')})`,
        ip,
        timestamp: FieldValue.serverTimestamp()
      });

      return sendSuccess(res, { targetUid, ...updates }, 'Hak akses pengguna berhasil diperbarui.');
    }

    return sendError(res, 'Aksi RBAC tidak valid.', 400, 'INVALID_ACTION');
  }
};
