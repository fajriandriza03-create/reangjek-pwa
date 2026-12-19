const { db } = require('../_lib/firebaseAdmin');
const { sendSuccess, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { VALID_ROLES } = require('../_middleware/roleGuard');
const { requireSuperAdmin, tsToIso, fail } = require('./_shared');

/**
 * GET /api/admin/users?role=driver&q=budi&limit=50
 * Daftar pengguna terbatas, field whitelist saja.
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    const role = sanitizeText(req.query?.role || '', 30);
    const q = sanitizeText(req.query?.q || '', 80).toLowerCase();
    let limit = Number(req.query?.limit || 50);
    if (!Number.isFinite(limit)) limit = 50;
    limit = Math.max(1, Math.min(100, Math.floor(limit)));

    let query = db.collection('users');
    if (role && VALID_ROLES.includes(role)) {
      query = query.where('role', '==', role);
    }
    const snap = await query.limit(q ? 200 : limit).get();

    let users = snap.docs.map((doc) => {
      const d = doc.data() || {};
      return {
        uid: doc.id,
        name: d.name || '',
        email: d.email || '',
        phone: d.phone || '',
        role: d.role || 'customer',
        status: d.status || 'active',
        // Akun lama tanpa field ini dianggap terverifikasi (lihat admin/partners).
        verificationStatus: d.verificationStatus || 'verified',
        isOnline: Boolean(d.isOnline),
        vehicleType: d.vehicleType || '',
        plateNumber: d.plateNumber || '',
        createdAt: tsToIso(d.createdAt)
      };
    });

    if (q) {
      users = users.filter((u) =>
        [u.name, u.email, u.phone].some((v) => String(v).toLowerCase().includes(q))
      );
    }
    users.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    users = users.slice(0, limit);

    return sendSuccess(res, { users, count: users.length });
  } catch (err) {
    return fail(res, err, '[ADMIN_USERS_ERROR]');
  }
};
