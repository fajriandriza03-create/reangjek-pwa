const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { logActivity, rupiah } = require('../shared/activity-log');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText,
  sanitizeNumber
} = require('../_lib/responseHelper');

/**
 * Manajemen Dua Dompet Driver (Dompet Kredit & Dompet Tunai), Progres Berlian, & Cash Out
 * GET  /api/driver/wallet-cashout -> Ambil saldo dua dompet, riwayat trip selesai, & riwayat Cash Out
 * POST /api/driver/wallet-cashout -> Ajukan pencairan dana (Cash Out) dari Dompet Tunai ke rekening bank
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['driver', 'super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'drv_wallet', maxRequests: 40, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  const drvRef = db.collection('driver_profiles').doc(authCtx.uid);
  const drvSnap = await drvRef.get();
  const drv = drvSnap.exists ? drvSnap.data() : { creditBalance: 0, cashBalance: 0, diamondPoints: 0, totalTrips: 0 };

  if (req.method === 'GET') {
    const [tripsSnap, wdSnap] = await Promise.all([
      db.collection('orders')
        .where('driverUid', '==', authCtx.uid)
        .where('orderStatus', '==', 'COMPLETED')
        .limit(30)
        .get(),
      db.collection('withdrawals')
        .where('uid', '==', authCtx.uid)
        .limit(20)
        .get()
    ]);

    const completedTrips = tripsSnap.docs
      .map((d) => ({ orderId: d.id, ...d.data() }))
      .sort((a, b) => (b.completedAt?._seconds || 0) - (a.completedAt?._seconds || 0));

    const withdrawals = wdSnap.docs
      .map((d) => ({ wdId: d.id, ...d.data() }))
      .sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));

    return sendSuccess(res, {
      wallet: {
        creditBalance: Number(drv.creditBalance || 0),
        cashBalance: Number(drv.cashBalance || 0),
        diamondPoints: Number(drv.diamondPoints || 0),
        diamondTarget: 150,
        totalTrips: Number(drv.totalTrips || 0)
      },
      completedTrips,
      withdrawals
    });
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const amount = sanitizeNumber(body.amount, 0, 10000, 50000000);
    const bankName = sanitizeText(body.bankName || '', 40).toUpperCase();
    const accountNumber = String(body.accountNumber || '').replace(/\D/g, '').slice(0, 30);
    const accountHolder = sanitizeText(body.accountHolder || '', 80);

    if (amount < 20000) {
      return sendError(res, 'Minimal pengajuan Cash Out adalah Rp 20.000.', 400, 'MIN_CASHOUT');
    }

    if (!bankName || accountNumber.length < 6 || !accountHolder) {
      return sendError(res, 'Nama bank, nomor rekening, dan atas nama wajib diisi lengkap.', 400, 'INVALID_BANK_INFO');
    }

    const currentCash = Number(drv.cashBalance || 0);
    if (amount > currentCash) {
      return sendError(res, 'Saldo Dompet Tunai Anda tidak mencukupi untuk jumlah pencairan ini.', 400, 'INSUFFICIENT_CASH_BALANCE');
    }

    // Potong saldo Dompet Tunai & buat tiket pencairan untuk disetujui Super Admin
    await drvRef.update({
      cashBalance: FieldValue.increment(-amount),
      updatedAt: FieldValue.serverTimestamp()
    });

    const wdRef = db.collection('withdrawals').doc();
    const wdPayload = {
      wdId: wdRef.id,
      uid: authCtx.uid,
      role: 'driver',
      amount,
      bankInfo: {
        bankName,
        accountNumber,
        accountHolder
      },
      status: 'PENDING',
      createdAt: FieldValue.serverTimestamp()
    };

    await wdRef.set(wdPayload);
    await logActivity(authCtx, 'cashout_requested',
      `Mengajukan pencairan saldo ${rupiah(amount)}.`,
      { targetType: 'cashout', targetId: wdRef.id, metadata: { amount } });

    return sendSuccess(
      res,
      wdPayload,
      `Pengajuan Cash Out ${amount.toLocaleString('id-ID')} berhasil dikirim! Menunggu transfer dari Super Admin.`
    );
  }
};
