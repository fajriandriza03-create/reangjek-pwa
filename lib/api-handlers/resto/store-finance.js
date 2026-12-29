const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { isInsideIndramayu } = require('../_lib/geoIndramayu');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText
} = require('../_lib/responseHelper');
const crypto = require('crypto');
const { logActivity, rupiah } = require('../shared/activity-log');
const { canonicalStatusOf } = require('../shared/order-status');

/** Rekening tersamar: ••••1234. Nomor penuh tidak keluar endpoint ini. */
function maskAccount(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  return d ? '••••' + d.slice(-4) : '';
}

/** Satu pengajuan pencairan keluar tanpa nomor rekening penuh. */
function serializeWithdrawal(id, data) {
  const d = data || {};
  const bank = d.bankInfo && typeof d.bankInfo === 'object' ? d.bankInfo : {};
  const { bankInfo: _omit, ...rest } = d;
  return {
    wdId: id, ...rest,
    bankName: bank.bankName || '',
    accountMasked: maskAccount(bank.accountNumber),
    accountHolder: bank.accountHolder || ''
  };
}

/**
 * Manajemen Profil Toko, Mode Sibuk, Jam Operasional, Promo & Pencairan Saldo Resto
 * GET  /api/resto/store-finance -> profil toko, statistik omzet, pencairan,
 *      promo sendiri, ulasan pembeli (tanpa nomor HP), jadwal, rekening tersamar
 * POST /api/resto/store-finance -> action: UPDATE_STORE | REQUEST_WITHDRAW |
 *      CREATE_PROMO | TOGGLE_PROMO | REPLY_REVIEW | UPDATE_SCHEDULE | UPDATE_BANK
 * Promo resto terikat restoId (order-create menolak kupon resto lain).
 * Rekening: nomor penuh hanya disimpan untuk pencairan yang disetujui
 * super admin; GET hanya mengembalikan 4 digit terakhir.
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
    const [ordersSnap, wdSnap, promosSnap] = await Promise.all([
      db.collection('orders')
        .where('restoId', '==', resto.restoId)
        .limit(200)
        .get(),
      db.collection('withdrawals')
        .where('uid', '==', authCtx.uid)
        .limit(20)
        .get(),
      db.collection('promos').where('restoId', '==', resto.restoId).limit(50).get()
    ]);

    let totalGrossSales = 0;
    let totalNetSales = 0;
    let totalStoreCommission = 0;
    let completedCount = 0;
    ordersSnap.forEach((d) => {
      const o = d.data() || {};
      if (canonicalStatusOf(o) === 'completed') {
        completedCount += 1;
        totalGrossSales += Number(o.itemsSubtotal || 0);
        // Bersih/komisi dari penyelesaian server saat order selesai;
        // order lama tanpa catatan penyelesaian tidak dikarang.
        totalNetSales += Number(o.storeNetAmount || 0);
        totalStoreCommission += Number(o.storeCommissionAmount || 0);
      }
    });

    const withdrawals = wdSnap.docs
      .map((d) => serializeWithdrawal(d.id, d.data()))
      .sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));

    const reviews = [];
    const dailySales = {};
    ordersSnap.forEach((d) => {
      const o = d.data() || {};
      if (o.customerRating != null) {
        reviews.push({
          orderId: d.id,
          orderCode: o.orderCode || '',
          rating: Number(o.customerRating),
          review: o.customerReview || '',
          restoReply: o.restoReply || '',
          customerName: o.customerName || 'Pembeli',
          createdAt: o.ratedAt || o.createdAt || null
        });
      }
      if (canonicalStatusOf(o) === 'completed') {
        const ms = o.createdAt && o.createdAt._seconds ? o.createdAt._seconds * 1000
          : Date.parse(o.createdAt || '');
        if (Number.isFinite(ms)) {
          const day = new Date(ms + 7 * 3600 * 1000).toISOString().slice(0, 10);
          dailySales[day] = (dailySales[day] || 0) + Number(o.itemsSubtotal || 0);
        }
      }
    });
    const bank = resto.bankInfo && typeof resto.bankInfo === 'object' ? resto.bankInfo : {};
    const bankDigits = String(bank.accountNumber || '').replace(/\D/g, '');
    // Profil keluar tanpa nomor rekening penuh.
    const { bankInfo: _omit, ...restoSafe } = resto;
    return sendSuccess(res, {
      resto: restoSafe,
      promos: promosSnap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) })),
      reviews: reviews.slice(0, 50),
      dailySales,
      schedule: resto.openSchedule && typeof resto.openSchedule === 'object' ? resto.openSchedule : {},
      holidays: Array.isArray(resto.holidays) ? resto.holidays : [],
      bank: {
        bankName: bank.bankName || '',
        accountHolder: bank.accountHolder || '',
        accountMasked: bankDigits ? '••••' + bankDigits.slice(-4) : ''
      },
      stats: {
        completedOrdersCount: completedCount,
        totalGrossSales,
        totalNetSales,
        totalStoreCommission,
        withdrawableBalance: Number(resto.balance || 0),
        // Utang komisi order tunai (uang menu sudah di tangan mitra,
        // komisi belum dipotong saldo).
        commissionDueBalance: Number(resto.commissionDueBalance || 0),
        // Komisi menu dipotong server saat order selesai (driver/orders):
        // resto 15%, Lapak UMKM 8% dari subtotal menu; saldo bertambah
        // bersih untuk non-tunai lunas.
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
      if (body.description !== undefined) updates.description = sanitizeText(body.description, 500);
      if (body.phone !== undefined) updates.phone = String(body.phone || '').replace(/\D/g, '').slice(0, 15);
      if (body.email !== undefined) updates.email = sanitizeText(body.email, 120);
      if (Array.isArray(body.facilities)) {
        updates.facilities = body.facilities.slice(0, 20).map((f) => sanitizeText(String(f), 40)).filter(Boolean);
      }
      if (body.notifPrefs && typeof body.notifPrefs === 'object') {
        updates.notifPrefs = {
          summary: body.notifPrefs.summary === true,
          wa: body.notifPrefs.wa === true,
          email: body.notifPrefs.email === true,
          sound: sanitizeText(String(body.notifPrefs.sound || ''), 40)
        };
      }
      if (resto.storeType === 'lapak_umkm' && body.isOpen === true) {
        // Lapak tidak bisa "dibuka" dari sini tanpa titik mangkal:
        // membuka hanya lewat Mulai Mangkal (tempat + titik + jam
        // tutup), supaya order-create tidak menerima order ke titik
        // yang kedaluwarsa/tidak ada.
        return sendError(res, 'Lapak dibuka lewat Mulai Mangkal (tempat, titik, dan jam tutup), bukan tombol buka toko.', 400, 'USE_START_MANGKAL');
      }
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
      const { bankInfo: _omitFresh, ...freshSafe } = fresh.data() || {};
      return sendSuccess(res, { resto: { restoId: fresh.id, ...freshSafe } }, 'Pengaturan toko berhasil disimpan.');
    }

    if (action === 'CREATE_PROMO') {
      const code = sanitizeText(body.code || '', 30).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
      if (code.length < 3) return sendError(res, 'Kode promo minimal 3 karakter.', 400, 'INVALID_CODE');
      const discountType = body.discountType === 'percent' ? 'percent' : 'fixed';
      const discountValue = Math.round(Number(body.discountValue));
      if (!Number.isFinite(discountValue) || discountValue <= 0 ||
          (discountType === 'percent' && discountValue > 50) ||
          (discountType === 'fixed' && discountValue > 100000)) {
        return sendError(res, 'Diskon resto maksimal 50% atau Rp100.000.', 400, 'INVALID_DISCOUNT');
      }
      for (const col of ['promos', 'vouchers', 'coupons']) {
        const existing = await db.collection(col).where('code', '==', code).limit(1).get();
        if (!existing.empty) return sendError(res, `Kode ${code} sudah dipakai. Pakai kode lain.`, 409, 'CODE_EXISTS');
      }
      const ref = db.collection('promos').doc();
      const promo = {
        code, name: sanitizeText(body.name || '', 100),
        discountType, discountValue,
        maxDiscount: Math.max(0, Math.round(Number(body.maxDiscount || 0)) || 0),
        minOrder: Math.max(0, Math.round(Number(body.minOrder || 0)) || 0),
        serviceType: resto.storeType === 'lapak_umkm' ? 'all' : 'reangfood',
        restoId: resto.restoId, storeName: resto.name || '',
        ownerUid: authCtx.uid, isActive: true, usedCount: 0,
        usageLimit: body.usageLimit ? Math.max(1, Math.round(Number(body.usageLimit))) : null,
        expiresAt: body.expiresAt && Number.isFinite(Date.parse(body.expiresAt))
          ? new Date(Date.parse(body.expiresAt)).toISOString() : null,
        createdAt: FieldValue.serverTimestamp()
      };
      await ref.set(promo);
      await logActivity(authCtx, 'resto_promo_created', `Membuat promo ${code}.`,
        { targetType: 'promo', targetId: ref.id });
      return sendSuccess(res, { id: ref.id, ...promo }, 'Promo dibuat dan aktif untuk toko ini.', 201);
    }

    if (action === 'TOGGLE_PROMO') {
      const promoId = sanitizeText(body.promoId || '', 80);
      const ref = db.collection('promos').doc(promoId);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).restoId !== resto.restoId) {
        return sendError(res, 'Promo tidak ditemukan di toko ini.', 404, 'NOT_FOUND');
      }
      const isActive = body.isActive === true;
      await ref.update({ isActive, updatedAt: FieldValue.serverTimestamp() });
      return sendSuccess(res, { id: promoId, isActive }, isActive ? 'Promo diaktifkan.' : 'Promo dimatikan.');
    }

    if (action === 'REPLY_REVIEW') {
      const orderId = sanitizeText(body.orderId || '', 80);
      const reply = sanitizeText(body.reply || '', 300);
      if (!orderId || !reply) return sendError(res, 'Balasan ulasan wajib diisi.', 400, 'BAD_REQUEST');
      const ref = db.collection('orders').doc(orderId);
      const snap = await ref.get();
      if (!snap.exists || (snap.data() || {}).restoId !== resto.restoId) {
        return sendError(res, 'Ulasan tidak ditemukan di toko ini.', 404, 'NOT_FOUND');
      }
      await ref.update({ restoReply: reply, restoRepliedAt: FieldValue.serverTimestamp() });
      return sendSuccess(res, { orderId, restoReply: reply }, 'Balasan ulasan tersimpan.');
    }

    if (action === 'UPDATE_SCHEDULE') {
      const days = ['senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu', 'minggu'];
      const raw = body.schedule && typeof body.schedule === 'object' ? body.schedule : {};
      const schedule = {};
      for (const day of days) {
        const d = raw[day];
        if (!d || typeof d !== 'object') continue;
        const open = /^\d{2}:\d{2}$/.test(d.open || '') ? d.open : '';
        const close = /^\d{2}:\d{2}$/.test(d.close || '') ? d.close : '';
        schedule[day] = { closed: d.closed === true, open, close };
      }
      const summary = days.filter((d) => schedule[d] && !schedule[d].closed && schedule[d].open)
        .map((d) => `${d} ${schedule[d].open}-${schedule[d].close}`).join(', ');
      const holidays = Array.isArray(body.holidays) ? body.holidays.slice(0, 60).map((h) => ({
        title: sanitizeText(String((h && h.title) || 'Libur'), 80),
        start: /^\d{4}-\d{2}-\d{2}$/.test((h && h.start) || '') ? h.start : '',
        end: /^\d{4}-\d{2}-\d{2}$/.test((h && h.end) || '') ? h.end : '',
        reason: sanitizeText(String((h && h.reason) || ''), 200)
      })).filter((h) => h.start) : null;
      await restoRef.update({
        openSchedule: schedule,
        ...(holidays ? { holidays } : {}),
        ...(summary ? { openHours: sanitizeText(summary, 200) } : {}),
        updatedAt: FieldValue.serverTimestamp()
      });
      return sendSuccess(res, { schedule, holidays }, 'Jadwal operasional tersimpan.');
    }

    if (action === 'UPDATE_BANK') {
      const bankName = sanitizeText(body.bankName || '', 40).toUpperCase();
      const accountNumber = String(body.accountNumber || '').replace(/\D/g, '').slice(0, 30);
      const accountHolder = sanitizeText(body.accountHolder || '', 80);
      if (!bankName || accountNumber.length < 6 || !accountHolder) {
        return sendError(res, 'Nama bank, nomor rekening (min 6 digit), dan nama pemilik wajib lengkap.', 400, 'INVALID_BANK');
      }
      await restoRef.update({
        bankInfo: { bankName, accountNumber, accountHolder },
        updatedAt: FieldValue.serverTimestamp()
      });
      await logActivity(authCtx, 'resto_bank_updated', 'Mengubah rekening pencairan toko.',
        { targetType: 'resto', targetId: resto.restoId });
      return sendSuccess(res, {
        bank: { bankName, accountHolder, accountMasked: '••••' + accountNumber.slice(-4) }
      }, 'Rekening pencairan tersimpan.');
    }

    if (action === 'REQUEST_WITHDRAW') {
      // Antrean yang sama untuk resto & Lapak UMKM (withdrawals,
      // diproses super admin di admin/finance). Saldo dipotong SEKALI
      // saat pengajuan dalam transaksi yang sama dengan pembuatan
      // antrean; ditolak admin = kembali ke saldo resto/lapak.
      // Kunci idempotensi klien membuat kirim ulang tidak memotong
      // dua kali.
      const amount = Math.round(Number(body.amount || 0));
      const savedBank = resto.bankInfo && typeof resto.bankInfo === 'object' ? resto.bankInfo : {};
      const bankName = sanitizeText(body.bankName || savedBank.bankName || '', 40).toUpperCase();
      const accountNumber = String(body.accountNumber || savedBank.accountNumber || '').replace(/\D/g, '').slice(0, 30);
      const accountHolder = sanitizeText(body.accountHolder || savedBank.accountHolder || '', 80);

      if (!Number.isFinite(amount) || amount < 20000 || amount > 100000000) {
        return sendError(res, 'Minimal penarikan dana adalah Rp 20.000.', 400, 'MIN_WITHDRAW');
      }
      if (!bankName || accountNumber.length < 6 || !accountHolder) {
        return sendError(res, 'Informasi rekening bank tujuan wajib diisi lengkap.', 400, 'INVALID_BANK');
      }

      const idemKey = String(body.idempotencyKey || '')
        .replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
      const wdId = idemKey
        ? 'wd_' + crypto.createHash('sha256')
          .update(authCtx.uid + ':' + idemKey).digest('hex').slice(0, 40)
        : null;
      const role = resto.storeType === 'lapak_umkm' ? 'lapak_umkm' : 'resto';
      let wdResult;
      try {
        await db.runTransaction(async (tx) => {
          const wdRef = wdId
            ? db.collection('withdrawals').doc(wdId)
            : db.collection('withdrawals').doc();
          const freshSnap = await tx.get(restoRef);
          if (!freshSnap.exists) {
            const e = new Error('RESTO_NOT_FOUND'); e.code = 'RESTO_NOT_FOUND'; throw e;
          }
          if (wdId) {
            const existing = await tx.get(wdRef);
            if (existing.exists) {
              const prev = existing.data() || {};
              if (prev.uid !== authCtx.uid) {
                const e = new Error('INSUFFICIENT_BALANCE');
                e.code = 'INSUFFICIENT_BALANCE'; throw e;
              }
              wdResult = { ...serializeWithdrawal(wdId, prev), duplicate: true };
              return;
            }
          }
          const fresh = freshSnap.data() || {};
          const currentBal = Number(fresh.balance || 0);
          if (amount > currentBal) {
            const e = new Error('INSUFFICIENT_BALANCE');
            e.code = 'INSUFFICIENT_BALANCE'; throw e;
          }
          tx.update(restoRef, {
            balance: currentBal - amount,
            updatedAt: FieldValue.serverTimestamp()
          });
          const wdData = {
            wdId: wdRef.id,
            uid: authCtx.uid,
            restoId: resto.restoId,
            role,
            amount,
            bankInfo: { bankName, accountNumber, accountHolder },
            status: 'PENDING',
            createdAt: FieldValue.serverTimestamp()
          };
          tx.set(wdRef, wdData);
          wdResult = { ...serializeWithdrawal(wdRef.id, wdData), duplicate: false };
        });
      } catch (e) {
        if (e && e.code === 'INSUFFICIENT_BALANCE') {
          return sendError(res, 'Saldo non-tunai tidak mencukupi.', 400, 'INSUFFICIENT_BALANCE');
        }
        if (e && e.code === 'RESTO_NOT_FOUND') {
          return sendError(res, 'Profil toko tidak ditemukan.', 404, 'RESTO_NOT_FOUND');
        }
        throw e;
      }
      if (!wdResult.duplicate) {
        await logActivity(authCtx, 'resto_cashout_requested',
          `${role === 'lapak_umkm' ? 'Lapak UMKM' : 'Restoran'} mengajukan pencairan saldo ${rupiah(amount)}.`,
          { targetType: 'cashout', targetId: wdResult.wdId, metadata: { amount, restoId: resto.restoId } });
      }

      return sendSuccess(res, wdResult,
        'Pengajuan pencairan saldo berhasil dikirim ke Super Admin!');
    }

    return sendError(res, 'Aksi toko tidak valid.', 400, 'INVALID_ACTION');
  }
};
