const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { checkRateLimit } = require('../_lib/rateLimiter');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText
} = require('../_lib/responseHelper');
const { logActivity } = require('../shared/activity-log');

module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;

  if (!checkRateLimit(req, res, { prefix: 'auth_session', maxRequests: 40, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  if (req.method === 'POST' && req.body && req.body.action === 'ACTIVATE_MERCHANT') {
    // Pengajuan mitra tidak boleh menimpa peran admin/driver/lapak:
    // super admin yang menekan ini tidak boleh terkunci dari panelnya.
    if (!['customer', 'resto'].includes(authCtx.user.role)) {
      return sendError(res, 'Akun ini sudah punya peran lain.', 403, 'ROLE_NOT_ALLOWED');
    }
    // Aktivasi merchant tidak lagi melewati verifikasi super admin:
    // akun yang belum terverifikasi masuk status 'pending' sampai disetujui
    // di panel super admin (tab Mitra). Akun resto lama yang sudah
    // terverifikasi tidak diturunkan statusnya.
    // Hanya resto lama (field kosong = grandfather) / resto terverifikasi
    // yang tetap verified; customer selalu pending walau ada field
    // verificationStatus sisa di dokumennya.
    const alreadyVerified = authCtx.user.role === 'resto' &&
      (authCtx.user.verificationStatus === 'verified' || !authCtx.user.verificationStatus);
    await db.collection('users').doc(authCtx.uid).set({
      role: 'resto',
      verificationStatus: alreadyVerified ? 'verified' : 'pending',
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    await logActivity(
      { uid: authCtx.uid, email: authCtx.email, name: authCtx.user.name, role: 'resto' },
      'merchant_activated',
      alreadyVerified ? 'Mengaktifkan akun mitra restoran.' : 'Mengaktifkan akun mitra restoran, menunggu verifikasi pemilik.',
      { targetType: 'user', targetId: authCtx.uid });
    return sendSuccess(res, { role: 'resto', redirectUrl: '/resto' }, alreadyVerified
      ? 'Akun Mitra ReangMerchant berhasil diaktifkan!'
      : 'Pengajuan Mitra ReangMerchant diterima. Akun aktif setelah diverifikasi super admin.');
  }

  if (req.method === 'POST' && req.body && req.body.action === 'ACTIVATE_LAPAK') {
    // Sama seperti ACTIVATE_MERCHANT: belum terverifikasi masuk 'pending'
    // sampai disetujui super admin; lapak yang sudah terverifikasi tidak
    // diturunkan. Profil lapaknya sendiri dibuat lewat REGISTER_LAPAK
    // (/api/lapak/profile). Peran lain (driver/resto/admin) tidak ditimpa.
    if (!['customer', 'lapak_umkm'].includes(authCtx.user.role)) {
      return sendError(res, 'Akun ini sudah punya peran lain.', 403, 'ROLE_NOT_ALLOWED');
    }
    const alreadyVerified = authCtx.user.role === 'lapak_umkm' &&
      authCtx.user.verificationStatus === 'verified';
    await db.collection('users').doc(authCtx.uid).set({
      role: 'lapak_umkm',
      verificationStatus: alreadyVerified ? 'verified' : 'pending',
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    await logActivity(
      { uid: authCtx.uid, email: authCtx.email, name: authCtx.user.name, role: 'lapak_umkm' },
      'lapak_activated',
      alreadyVerified ? 'Mengaktifkan akun Lapak UMKM.' : 'Mengaktifkan akun Lapak UMKM, menunggu verifikasi super admin.',
      { targetType: 'user', targetId: authCtx.uid });
    return sendSuccess(res, { role: 'lapak_umkm', redirectUrl: '/lapak-umkm' }, alreadyVerified
      ? 'Akun Lapak UMKM berhasil diaktifkan!'
      : 'Pengajuan Lapak UMKM diterima. Akun aktif setelah diverifikasi super admin.');
  }

  const { uid, user } = authCtx;

  // Alamat bersih yang benar-benar ada; alamat lama per peran
  // sudah tidak ada dan membuat login resto mendarat 404.
  const ROLE_DASHBOARDS = {
    super_admin: '/admin',
    admin_ops: '/admin-ops',
    resto: '/resto',
    lapak_umkm: '/lapak-umkm',
    driver: '/driver',
    customer: '/'
  };

  if (req.method === 'GET') {
    let partnerProfile = null;

    if (user.role === 'driver') {
      const drvSnap = await db.collection('driver_profiles').doc(uid).get();
      if (drvSnap.exists) partnerProfile = drvSnap.data();
    } else if (user.role === 'resto' || user.role === 'lapak_umkm') {
      const restoQuery = await db.collection('resto_profiles').where('ownerUid', '==', uid).limit(1).get();
      if (!restoQuery.empty) partnerProfile = restoQuery.docs[0].data();
    }

    return sendSuccess(res, {
      user: {
        uid: user.uid,
        email: user.email,
        name: user.name,
        phone: user.phone || '',
        defaultAddress: user.defaultAddress || null,
        savedAddresses: Array.isArray(user.savedAddresses) ? user.savedAddresses : [],
        role: user.role,
        verificationStatus: user.verificationStatus || null,
        status: user.status,
        photoUrl: user.photoUrl || '',
        rewardPoints: user.rewardPoints || 0
      },
      partnerProfile,
      redirectUrl: ROLE_DASHBOARDS[user.role] || '/'
    }, 'Sesi aktif terverifikasi');
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const updates = {
      updatedAt: FieldValue.serverTimestamp()
    };

    if (typeof body.name === 'string' && body.name.trim().length >= 2) {
      updates.name = sanitizeText(body.name, 80);
    }

    if (typeof body.phone === 'string') {
      const cleanPhone = body.phone.replace(/\D/g, '').slice(0, 15);
      if (cleanPhone.length > 0 && cleanPhone.length < 9) {
        return sendError(res, 'Nomor WhatsApp/HP minimal 9 digit angka.', 400, 'INVALID_PHONE');
      }
      updates.phone = cleanPhone;
    }

    if (body.defaultAddress && typeof body.defaultAddress === 'object') {
      const addr = body.defaultAddress;
      updates.defaultAddress = {
        label: sanitizeText(String(addr.label || 'Rumah'), 30),
        district: sanitizeText(String(addr.district || ''), 80),
        address: sanitizeText(String(addr.address || ''), 240),
        lat: Number(addr.lat) || -6.3275,
        lng: Number(addr.lng) || 108.3249
      };
    }

    if (Array.isArray(body.savedAddresses)) {
      updates.savedAddresses = body.savedAddresses.slice(0, 5).map((a) => ({
        label: sanitizeText(String((a && a.label) || 'Rumah'), 30),
        district: sanitizeText(String((a && a.district) || ''), 80),
        address: sanitizeText(String((a && a.address) || ''), 240),
        lat: Number(a && a.lat) || null,
        lng: Number(a && a.lng) || null
      })).filter((a) => a.address);
    }

    await db.collection('users').doc(uid).update(updates);
    await logActivity(authCtx, 'profile_updated', 'Memperbarui profil akun.',
      { targetType: 'user', targetId: uid });
    const freshSnap = await db.collection('users').doc(uid).get();

    const fresh = freshSnap.data() || {};
    return sendSuccess(res, {
      user: {
        uid, email: fresh.email || user.email, name: fresh.name || '',
        phone: fresh.phone || '', defaultAddress: fresh.defaultAddress || null,
        savedAddresses: Array.isArray(fresh.savedAddresses) ? fresh.savedAddresses : [],
        role: fresh.role || user.role,
        verificationStatus: fresh.verificationStatus || null,
        photoUrl: fresh.photoUrl || '', rewardPoints: fresh.rewardPoints || 0
      },
      redirectUrl: ROLE_DASHBOARDS[user.role] || '/'
    }, 'Profil berhasil diperbarui');
  }
};
