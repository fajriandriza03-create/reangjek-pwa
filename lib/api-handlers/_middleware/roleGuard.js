const { sendError } = require('../_lib/responseHelper');

const VALID_ROLES = ['super_admin', 'admin_ops', 'resto', 'lapak_umkm', 'driver', 'customer'];

/**
 * Middleware RBAC 6 Role ReangJek (termasuk lapak_umkm)
 * Memastikan user memiliki salah satu role yang diizinkan untuk mengakses endpoint.
 * @param {object} authContext - Hasil dari verifyAuth(req, res)
 * @param {object} res - Response HTTP
 * @param {string[]} allowedRoles - Daftar role yang diizinkan
 * @returns {boolean} true jika lolos, false jika ditolak (sudah kirim 403)
 */
function requireRole(authContext, res, allowedRoles = []) {
  if (!authContext || !authContext.user) {
    sendError(res, 'Konteks autentikasi tidak valid.', 401, 'UNAUTHORIZED');
    return false;
  }

  // Dokumen peran harus milik uid token ini sendiri, bukan dokumen
  // ber-email sama milik uid lain.
  if (authContext.user.uid && authContext.uid && authContext.user.uid !== authContext.uid) {
    sendError(res, 'Konteks autentikasi tidak valid.', 403, 'UID_MISMATCH');
    return false;
  }
  if (authContext.user.status === 'suspended' || authContext.user.status === 'banned') {
    sendError(res, 'Akun ReangJek Anda sedang dinonaktifkan sementara.', 403, 'ACCOUNT_SUSPENDED');
    return false;
  }

  const userRole = authContext.user.role;
  if (!VALID_ROLES.includes(userRole)) {
    sendError(res, 'Role akun tidak dikenali oleh sistem ReangJek.', 403, 'INVALID_ROLE');
    return false;
  }

  if (allowedRoles.length > 0 && !allowedRoles.includes(userRole)) {
    sendError(
      res,
      `Akses ditolak. Fitur ini khusus untuk role: ${allowedRoles.join(', ')}.`,
      403,
      'FORBIDDEN_ROLE'
    );
    return false;
  }

  return true;
}

module.exports = {
  VALID_ROLES,
  requireRole
};
