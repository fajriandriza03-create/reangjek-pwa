const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { logActivity } = require('../shared/activity-log');

/**
 * Profil driver sendiri.
 * GET  /api/driver/profile -> nama/HP/kendaraan/rekening (tersamar)/
 *      pilihan layanan tersimpan.
 * POST /api/driver/profile { name?, phone?, serviceFilters? }
 * Plat & jenis kendaraan TIDAK bisa diubah sendiri (gerbang layanan
 * bergantung padanya) — perubahan lewat verifikasi super admin.
 * Rekening pencairan juga tidak diubah di sini (uang nyata).
 */
const SERVICES = ['REANG_BIKE', 'REANG_CAR', 'REANG_FOOD', 'REANG_MART', 'REANG_JASTIP', 'REANG_EXPRESS'];

function maskAccount(num) {
  const digits = String(num || '').replace(/\D/g, '');
  return digits ? '••••' + digits.slice(-4) : '';
}

module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) return methodNotAllowed(res, ['GET', 'POST']);
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['driver', 'super_admin'])) return;
  if (!checkRateLimit(req, res, { prefix: 'driver_profile', maxRequests: 40, windowMs: 60000, uid: authCtx.uid })) return;
  try {
    const uid = authCtx.uid;
    if (req.method === 'POST') {
      const body = req.body || {};
      const userUpdates = { updatedAt: FieldValue.serverTimestamp() };
      if (typeof body.name === 'string' && body.name.trim().length >= 2) {
        userUpdates.name = sanitizeText(body.name, 80);
      }
      if (typeof body.phone === 'string') {
        const phone = body.phone.replace(/\D/g, '').slice(0, 15);
        if (phone && phone.length < 9) return sendError(res, 'Nomor HP minimal 9 digit angka.', 400, 'INVALID_PHONE');
        userUpdates.phone = phone;
      }
      if (Object.keys(userUpdates).length > 1) {
        await db.collection('users').doc(uid).update(userUpdates);
      }
      if (Array.isArray(body.serviceFilters)) {
        const filters = [...new Set(body.serviceFilters.filter((s) => SERVICES.includes(s)))];
        await db.collection('driver_profiles').doc(uid).set({
          serviceFilters: filters, updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        await logActivity(authCtx, 'driver_services_updated', 'Mengubah pilihan layanan aktif.',
          { targetType: 'user', targetId: uid });
      }
    }
    const [userSnap, profSnap] = await Promise.all([
      db.collection('users').doc(uid).get(),
      db.collection('driver_profiles').doc(uid).get()
    ]);
    const user = userSnap.exists ? (userSnap.data() || {}) : {};
    const prof = profSnap.exists ? (profSnap.data() || {}) : {};
    return sendSuccess(res, {
      driver: {
        uid,
        name: user.name || '',
        email: user.email || authCtx.email || '',
        phone: user.phone || '',
        photoUrl: user.photoUrl || '',
        vehicleType: prof.vehicleType || user.vehicleType || '',
        vehicleModel: prof.vehicleModel || user.vehicleBrand || '',
        plateNumber: prof.plateNumber || user.plateNumber || '',
        rating: Number.isFinite(Number(prof.rating != null ? prof.rating : user.rating))
          ? Number(prof.rating != null ? prof.rating : user.rating) : null,
        totalTrips: Number(prof.totalTrips || 0),
        verificationStatus: user.verificationStatus || prof.verificationStatus || 'verified',
        isOnline: Boolean(prof.isOnline != null ? prof.isOnline : user.isOnline),
        serviceFilters: Array.isArray(prof.serviceFilters) ? prof.serviceFilters : [],
        bankName: user.bankName || '',
        bankAccountMasked: maskAccount(user.bankAccountNumber),
        bankAccountName: user.bankAccountName || '',
        walletBalance: Number(user.walletBalance || 0)
      }
    });
  } catch (err) {
    console.error('[driver/profile]', err && err.message);
    return sendError(res, 'Profil driver gagal dimuat. Coba lagi sebentar.', 500, 'DRIVER_PROFILE_ERROR');
  }
};
