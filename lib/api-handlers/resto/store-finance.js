const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { isInsideIndramayu } = require('../_lib/geoIndramayu');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText,
  sanitizeNumber
} = require('../_lib/responseHelper');
const { logActivity, rupiah } = require('../shared/activity-log');

/**
 * Manajemen Profil Toko, Mode Sibuk, Jam Operasional, Promo & Pencairan Saldo Resto
 * GET  /api/resto/store-finance -> Ambil profil toko, statistik omzet, & riwayat pencairan dana
 * POST /api/resto/store-finance -> action: UPDATE_STORE | REQUEST_WITHDRAW
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['resto', 'lapak_umkm', 'super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'resto_fin', maxRequests: 40, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  const restoQuery = await db.collection('resto_profiles').where('ownerUid', '==', authCtx.uid).limit(1).get();
  if (restoQuery.empty) {
    return sendError(res, authCtx.user.role === 'lapak_umkm'
      ? 'Profil Lapak UMKM tidak ditemukan.'
      : 'Profil resto tidak ditemukan.', 404, 'RESTO_NOT_FOUND');
  }

  const restoRef = restoQuery.docs[0].ref;
  const resto = { restoId: restoQuery.docs[0].id, ...restoQuery.docs[0].data() };

  if (req.method === 'GET') {
    const [ordersSnap, wdSnap] = await Promise.all([
      db.collection('orders')
        .where('restoId', '==', resto.restoId)
        .limit(200)
        .get(),
      db.collection('withdrawals')
        .where('uid', '==', authCtx.uid)
        .limit(20)
        .get()
    ]);

    let totalGrossSales = 0;
    let completedCount = 0;
    ordersSnap.forEach((d) => {
      const o = d.data() || {};
      const st = String(o.orderStatus || o.status || '').toUpperCase();
      if (st === 'COMPLETED') {
        completedCount += 1;
        totalGrossSales += Number(o.itemsSubtotal || 0);
      }
    });

    const withdrawals = wdSnap.docs
      .map((d) => ({ wdId: d.id, ...d.data() }))
      .sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));

    return sendSuccess(res, {
      resto,
      stats: {
        completedOrdersCount: completedCount,
        totalGrossSales,
        withdrawableBalance: Number(resto.balance || 0),
        // Komisi dari profil: Lapak UMKM 8%, resto bawaan 15%.
        // Endpoint ini tidak memotong komisi uang; potongan saat order
        // selesai ada di alur order/admin (di luar file ini).
        commissionPercent: Number.isFinite(Number(resto.commissionPercent))
          ? Number(resto.commissionPercent)
          : (resto.storeType === 'lapak_umkm' ? 8 : 15),
        isLapakUmkm: resto.storeType === 'lapak_umkm'
      },
      withdrawals
    });
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const action = body.action || 'UPDATE_STORE';

    if (action === 'UPDATE_STORE') {
      const updates = {
        updatedAt: FieldValue.serverTimestamp()
      };

      if (body.name) updates.name = sanitizeText(body.name, 80);
      if (body.category) updates.category = sanitizeText(body.category, 50);
      if (body.address) updates.address = sanitizeText(body.address, 180);
      if (body.openHours) updates.openHours = sanitizeText(body.openHours, 40);
      if (body.promoText !== undefined) updates.promoText = sanitizeText(body.promoText, 120);
      if (typeof body.isOpen === 'boolean') updates.isOpen = body.isOpen;
      if (resto.storeType === 'lapak_umkm' && body.isOpen === false &&
          resto.mangkalActive && typeof resto.mangkalActive === 'object') {
        // Tutup dari dashboard keuangan = Tutup Lapak; membuka lapak
        // tetap lewat Mulai Mangkal (butuh tempat + titik + jam tutup).
        updates.mangkalActive = { ...resto.mangkalActive, closedManually: true };
      }
      if (typeof body.busyMode === 'boolean') updates.busyMode = body.busyMode;

      if (body.lat !== undefined && body.lng !== undefined) {
        const lat = Number(body.lat);
        const lng = Number(body.lng);
        if (isInsideIndramayu(lat, lng)) {
          updates.lat = lat;
          updates.lng = lng;
        }
      }

      await restoRef.update(updates);
      const storeSummary = typeof updates.isOpen === 'boolean'
        ? (updates.isOpen ? 'Membuka toko.' : 'Menutup toko.')
        : 'Mengubah pengaturan toko (nama/jam buka/promo).';
      await logActivity(authCtx, typeof updates.isOpen === 'boolean' ? (updates.isOpen ? 'store_opened' : 'store_closed') : 'store_updated',
        storeSummary, { targetType: 'resto', targetId: resto.restoId });
      const fresh = await restoRef.get();
      return sendSuccess(res, { resto: { restoId: fresh.id, ...fresh.data() } }, 'Pengaturan toko berhasil disimpan.');
    }

    if (action === 'REQUEST_WITHDRAW') {
      const amount = sanitizeNumber(body.amount, 0, 20000, 100000000);
      const bankName = sanitizeText(body.bankName || '', 40).toUpperCase();
      const accountNumber = String(body.accountNumber || '').replace(/\D/g, '').slice(0, 30);
      const accountHolder = sanitizeText(body.accountHolder || '', 80);

      if (amount < 20000) {
        return sendError(res, 'Minimal penarikan dana Resto adalah Rp 20.000.', 400, 'MIN_WITHDRAW');
      }
      if (!bankName || accountNumber.length < 6 || !accountHolder) {
        return sendError(res, 'Informasi rekening bank tujuan wajib diisi lengkap.', 400, 'INVALID_BANK');
      }

      const currentBal = Number(resto.balance || 0);
      if (amount > currentBal) {
        return sendError(res, 'Saldo non-tunai resto tidak mencukupi.', 400, 'INSUFFICIENT_BALANCE');
      }

      await restoRef.update({
        balance: FieldValue.increment(-amount),
        updatedAt: FieldValue.serverTimestamp()
      });

      const wdRef = db.collection('withdrawals').doc();
      const wdData = {
        wdId: wdRef.id,
        uid: authCtx.uid,
        restoId: resto.restoId,
        role: authCtx.user.role === 'lapak_umkm' ? 'lapak_umkm' : 'resto',
        amount,
        bankInfo: { bankName, accountNumber, accountHolder },
        status: 'PENDING',
        createdAt: FieldValue.serverTimestamp()
      };
      await wdRef.set(wdData);
      await logActivity(authCtx, 'resto_cashout_requested',
        `Restoran mengajukan pencairan saldo ${rupiah(amount)}.`,
        { targetType: 'cashout', targetId: wdRef.id, metadata: { amount, restoId: resto.restoId } });

      return sendSuccess(res, wdData, 'Pengajuan pencairan saldo Resto berhasil dikirim ke Super Admin!');
    }

    return sendError(res, 'Aksi toko tidak valid.', 400, 'INVALID_ACTION');
  }
};
