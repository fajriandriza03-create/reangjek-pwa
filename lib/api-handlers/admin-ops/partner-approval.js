const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText,
  getClientIp
} = require('../_lib/responseHelper');

/**
 * Verifikasi Pendaftaran Mitra Driver & Resto / Toko Indramayu
 * GET  /api/admin-ops/partner-approval -> Daftar pengajuan mitra (driver & resto)
 * POST /api/admin-ops/partner-approval -> Setujui (APPROVE) atau Tolak (REJECT) pendaftaran mitra
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['admin_ops', 'super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'ops_partner', maxRequests: 50, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  if (req.method === 'GET') {
    const snap = await db.collection('partner_applications')
      .orderBy('createdAt', 'desc')
      .limit(80)
      .get();

    const applications = snap.docs.map((doc) => ({ appId: doc.id, ...doc.data() }));
    return sendSuccess(res, { applications });
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const appId = sanitizeText(body.appId || '', 80);
    const decision = body.decision; // 'APPROVED' | 'REJECTED'
    const note = sanitizeText(body.note || '', 200);

    if (!appId || !['APPROVED', 'REJECTED'].includes(decision)) {
      return sendError(res, 'ID pendaftaran dan keputusan wajib diisi.', 400, 'INVALID_DECISION');
    }

    const appRef = db.collection('partner_applications').doc(appId);
    const appSnap = await appRef.get();

    if (!appSnap.exists) {
      return sendError(res, 'Data pengajuan mitra tidak ditemukan.', 404, 'APP_NOT_FOUND');
    }

    const appData = appSnap.data();
    if (appData.status !== 'PENDING') {
      return sendError(res, 'Pengajuan mitra ini sudah diproses sebelumnya.', 400, 'ALREADY_PROCESSED');
    }

    if (decision === 'APPROVED') {
      const applicantUid = appData.uid;

      if (appData.partnerType === 'driver') {
        await db.collection('users').doc(applicantUid).update({
          role: 'driver',
          phone: appData.phone || '',
          updatedAt: FieldValue.serverTimestamp()
        });

        await db.collection('driver_profiles').doc(applicantUid).set(
          {
            uid: applicantUid,
            vehicleType: appData.vehicleType || 'MOTOR',
            plateNumber: appData.plateNumber || '-',
            vehicleModel: appData.vehicleModel || '-',
            isOnline: false,
            lat: -6.3264,
            lng: 108.3200,
            serviceFilters: ['REANG_BIKE', 'REANG_FOOD', 'REANG_MART', 'REANG_JASTIP', 'REANG_EXPRESS'],
            maxCashModal: 100000,
            creditBalance: 25000, // Bonus saldo deposit awal mitra baru Indramayu
            cashBalance: 0,
            rating: 5.0,
            totalTrips: 0,
            docsVerified: true,
            docs: appData.docs || {},
            updatedAt: FieldValue.serverTimestamp()
          },
          { merge: true }
        );
      } else if (appData.partnerType === 'resto') {
        await db.collection('users').doc(applicantUid).update({
          role: 'resto',
          phone: appData.phone || '',
          updatedAt: FieldValue.serverTimestamp()
        });

        const restoRef = db.collection('resto_profiles').doc();
        await restoRef.set({
          restoId: restoRef.id,
          ownerUid: applicantUid,
          name: appData.storeName || 'Warung Lokal Indramayu',
          category: appData.storeCategory || 'Kuliner Indramayu',
          address: appData.storeAddress || 'Kabupaten Indramayu',
          lat: Number(appData.lat || -6.3264),
          lng: Number(appData.lng || 108.3200),
          isOpen: true,
          busyMode: false,
          openHours: '08:00 - 21:00',
          balance: 0,
          rating: 5.0,
          createdAt: FieldValue.serverTimestamp()
        });
      }
    }

    await appRef.update({
      status: decision,
      reviewNote: note,
      reviewedBy: authCtx.uid,
      reviewedAt: FieldValue.serverTimestamp()
    });

    await db.collection('audit_logs').add({
      actorUid: authCtx.uid,
      action: `PARTNER_${decision}`,
      target: `${appData.partnerType.toUpperCase()} - ${appData.applicantName} (${appData.uid})`,
      ip: getClientIp(req),
      timestamp: FieldValue.serverTimestamp()
    });

    return sendSuccess(
      res,
      { appId, status: decision },
      decision === 'APPROVED'
        ? 'Mitra berhasil disetujui dan role akun otomatis aktif!'
        : 'Pendaftaran mitra ditolak.'
    );
  }
};
