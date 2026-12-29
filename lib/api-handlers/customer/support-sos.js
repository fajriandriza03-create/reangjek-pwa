const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText,
  sanitizeNumber,
  maskPhone
} = require('../_lib/responseHelper');
const { logActivity } = require('../shared/activity-log');

/**
 * Tombol Darurat SOS, Share My Ride, Pendaftaran Mitra (Driver/Resto), & Tiket Bantuan
 * POST /api/customer/support-sos
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return methodNotAllowed(res, ['POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['customer', 'driver', 'resto', 'lapak_umkm', 'admin_ops', 'super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'support_sos', maxRequests: 25, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  const body = req.body || {};
  const action = body.action;

  // 1. Tombol Darurat SOS (Kirim sinyal langsung ke Admin Operasional Indramayu)
  if (action === 'TRIGGER_SOS') {
    const sosRef = db.collection('sos_alerts').doc();
    const payload = {
      sosId: sosRef.id,
      uid: authCtx.uid,
      reporterName: authCtx.user.name || 'Pengguna ReangJek',
      // Panel membaca reporterPhone (super admin) dan phone (admin ops);
      // keduanya diisi TERSAMAR saja, nomor utuh tidak ikut tersimpan.
      reporterPhone: maskPhone(authCtx.user.phone || ''),
      phone: maskPhone(authCtx.user.phone || ''),
      role: authCtx.user.role,
      orderId: sanitizeText(body.orderId || '', 80),
      message: sanitizeText(body.message || 'Tombol darurat SOS ditekan! Butuh bantuan segera.', 250),
      lat: sanitizeNumber(body.lat, -6.3264, -90, 90),
      lng: sanitizeNumber(body.lng, 108.3200, -180, 180),
      status: 'OPEN',
      createdAt: FieldValue.serverTimestamp()
    };

    await sosRef.set(payload);
    await logActivity(authCtx, 'sos_triggered', 'Menekan tombol darurat SOS.',
      { targetType: 'sos', targetId: sosRef.id, metadata: { orderId: payload.orderId } });
    return sendSuccess(res, payload, 'Sinyal darurat SOS terkirim ke pusat kendali Admin Operasional Indramayu!');
  }

  // 2. Pengajuan Pendaftaran Mitra Driver / Resto Baru oleh Warga Indramayu
  if (action === 'APPLY_PARTNER') {
    // Pengajuan mitra dari akun admin bisa menimpa peran admin saat
    // disetujui; akun admin tidak mengajukan diri jadi mitra.
    if (['super_admin', 'admin_ops'].includes(authCtx.user.role)) {
      return sendError(res, 'Akun admin tidak bisa mengajukan diri jadi mitra.', 403, 'ROLE_NOT_ALLOWED');
    }
    const partnerType = ['resto', 'lapak_umkm'].includes(body.partnerType) ? body.partnerType : 'driver';
    const phone = String(body.phone || '').replace(/\D/g, '').slice(0, 15);

    if (phone.length < 9) {
      return sendError(res, 'Nomor WhatsApp aktif wajib diisi minimal 9 digit.', 400, 'INVALID_PHONE');
    }

    const appRef = db.collection('partner_applications').doc();
    const appData = {
      appId: appRef.id,
      uid: authCtx.uid,
      applicantName: sanitizeText(body.applicantName || authCtx.user.name || 'Warga Indramayu', 80),
      phone,
      partnerType,
      status: 'PENDING',
      createdAt: FieldValue.serverTimestamp()
    };

    if (partnerType === 'driver') {
      appData.vehicleType = body.vehicleType === 'CAR' ? 'CAR' : 'MOTOR';
      appData.plateNumber = sanitizeText(body.plateNumber || '', 20).toUpperCase();
      appData.vehicleModel = sanitizeText(body.vehicleModel || '', 60);
      // Nomor SIM utuh TIDAK disimpan (dokumen identitas dicek manual,
      // tidak disimpan di aplikasi): cukup ada/tidak + tersamar.
      const simRaw = sanitizeText(body.simNumber || '', 40).replace(/[^A-Za-z0-9]/g, '');
      appData.hasSimNumber = simRaw.length >= 6;
      appData.simNumberMasked = appData.hasSimNumber
        ? `${simRaw.slice(0, 2)}****${simRaw.slice(-2)}` : '';

      if (!appData.plateNumber || !appData.hasSimNumber) {
        return sendError(res, 'Plat nomor kendaraan dan nomor SIM wajib diisi.', 400, 'INCOMPLETE_DRIVER_DOCS');
      }
    } else {
      appData.storeName = sanitizeText(body.storeName || '', 80);
      appData.storeCategory = sanitizeText(body.storeCategory || 'Kuliner Indramayu', 50);
      appData.storeAddress = sanitizeText(body.storeAddress || '', 180);
      appData.lat = sanitizeNumber(body.lat, -6.3264, -6.65, -6.20);
      appData.lng = sanitizeNumber(body.lng, 108.3200, 107.85, 108.55);

      if (!appData.storeName || !appData.storeAddress) {
        return sendError(res, 'Nama usaha/resto dan alamat Indramayu wajib diisi.', 400, 'INCOMPLETE_RESTO_DOCS');
      }
    }

    await appRef.set(appData);
    await logActivity(authCtx, 'partner_applied',
      partnerType === 'resto' ? `Mengajukan diri jadi mitra restoran (${appData.storeName}).`
        : partnerType === 'lapak_umkm' ? `Mengajukan diri jadi Lapak UMKM (${appData.storeName}).`
        : 'Mengajukan diri jadi mitra driver.',
      { targetType: 'partner_application', targetId: appRef.id, metadata: { partnerType } });
    return sendSuccess(
      res,
      { appId: appRef.id },
      'Pendaftaran mitra berhasil dikirim! Admin Operasional Indramayu akan segera memverifikasi berkas Anda.'
    );
  }

  return sendError(res, 'Aksi bantuan/SOS tidak valid.', 400, 'INVALID_ACTION');
};
