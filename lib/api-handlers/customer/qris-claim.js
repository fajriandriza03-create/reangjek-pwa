const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText } = require('../_lib/securityGuard');
const { logActivity } = require('../shared/activity-log');
const { isTalanganOrder, receiptApproved, walletCreditAmountOf } =
  require('../shared/jastip-talangan');

/**
 * POST /api/customer/qris-claim { orderId, amount }
 *
 * QRIS kode unik OTOMATIS (keputusan Yuti 2026-12-23): pelanggan menekan
 * "Saya sudah bayar" dan memasukkan nominal persis yang dibayar. Server
 * mencocokkan dengan qrisPayAmount (total + kode unik) yang dicadangkan
 * untuk order ini. Cocok + belum kedaluwarsa + belum diklaim = langsung
 * paid_verified (sumber 'otomatis') tanpa persetujuan admin. Admin hanya
 * mengecek daftar pembayaran otomatis dan bisa membatalkan lunas
 * (revoke) bila mutasi tidak ada.
 *
 * Jujur teknis: QRIS statis tidak punya API mutasi, jadi ini pencocokan
 * klaim nominal persis, bukan bukti uang masuk dari bank. Pengaman:
 * nominal persis berkode unik yang hanya diketahui pembeli order ini,
 * masa berlaku 5 menit, maks 3x klaim salah, transaksi atomik anti
 * dobel, log aktivitas, revoke super admin.
 */
const MAX_CLAIMS = 3;

function toMillis(v) {
  if (!v) return null;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v;
  if (typeof v === 'string') { const t = Date.parse(v); return isNaN(t) ? null : t; }
  if (v._seconds != null) return Number(v._seconds) * 1000;
  if (v.seconds != null) return Number(v.seconds) * 1000;
  return null;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  }
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  const role = (authCtx.user && authCtx.user.role) || 'customer';
  if (!['customer', 'super_admin'].includes(role)) {
    return sendError(res, 'Hanya pelanggan yang bisa mengklaim pembayaran.', 403, 'FORBIDDEN');
  }

  try {
    const orderId = sanitizeText(req.body?.orderId, 80);
    const amount = Math.round(Number(req.body?.amount));
    const idemKey = sanitizeText(req.body?.idempotencyKey, 80);
    if (!orderId) return sendError(res, 'ID pesanan wajib disertakan.', 400, 'BAD_REQUEST');
    if (!Number.isFinite(amount) || amount <= 0) {
      return sendError(res, 'Isi nominal persis yang kamu bayar.', 400, 'BAD_REQUEST');
    }

    const orderRef = db.collection('orders').doc(orderId);
    let outcome;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(orderRef);
      if (!snap.exists) { const e = new Error('NOT_FOUND'); e.code = 'NOT_FOUND'; throw e; }
      const order = snap.data() || {};
      if (order.customerId !== authCtx.uid) { const e = new Error('FORBIDDEN'); e.code = 'FORBIDDEN'; throw e; }

      if (order.paymentStatus === 'paid_verified') {
        // Replay klaim yang sama (idempotency key sama) aman: tidak kredit dobel.
        outcome = { alreadyPaid: true, orderCode: order.orderCode || '', qrisPayAmount: Number(order.qrisPayAmount || 0) };
        return;
      }
      if (order.paymentStatus !== 'awaiting_qris_verification') {
        const e = new Error('NOT_AWAITING'); e.code = 'NOT_AWAITING'; e.currentStatus = order.paymentStatus || ''; throw e;
      }
      // Talangan: kode hanya sah untuk total akhir struk disetujui.
      if (isTalanganOrder(order) && !receiptApproved(order)) {
        const e = new Error('NOT_AWAITING'); e.code = 'NOT_AWAITING'; throw e;
      }
      const attempts = Number(order.qrisClaimAttempts || 0);
      if (attempts >= MAX_CLAIMS) { const e = new Error('CLAIM_LIMIT'); e.code = 'CLAIM_LIMIT'; throw e; }

      const expiresMs = toMillis(order.qrisExpiresAt);
      if (expiresMs && Date.now() > expiresMs) {
        tx.update(orderRef, { qrisClaimAttempts: attempts + 1, updatedAt: FieldValue.serverTimestamp() });
        outcome = { error: 'EXPIRED' }; return;
      }
      if (amount !== Number(order.qrisPayAmount || 0)) {
        tx.update(orderRef, { qrisClaimAttempts: attempts + 1, qrisClaimLocked: attempts + 1 >= MAX_CLAIMS, qrisAnomaly: attempts + 1 >= MAX_CLAIMS, updatedAt: FieldValue.serverTimestamp() });
        outcome = { error: 'AMOUNT_MISMATCH', remaining: MAX_CLAIMS - attempts - 1 }; return;
      }

      const upd = {
        paymentStatus: 'paid_verified',
        qrisPaidSource: 'otomatis',
        qrisClaimedAmount: amount,
        qrisClaimKey: idemKey || '',
        qrisClaimRef: 'CLM-' + orderId.slice(-6).toUpperCase() + '-' + (attempts + 1),
        qrisClaimedAt: FieldValue.serverTimestamp(),
        qrisVerifiedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      };
      // Order sudah selesai: kredit dompet driver sekali saja.
      if (order.status === 'completed' && order.driverId && !order.walletCredited) {
        // Talangan: ongkir bersih + penggantian talangan struk.
        const net = isTalanganOrder(order) ? walletCreditAmountOf(order)
          : Number(order.driverNetEarning ?? Math.max(0, Number(order.totalAmount || 0) - Math.round(Number(order.totalAmount || 0) * 0.15)));
        if (net > 0) {
          tx.update(db.collection('users').doc(order.driverId), { walletBalance: FieldValue.increment(net) });
          upd.walletCredited = true;
          upd.walletCreditedAmount = net;
        }
      }
      tx.update(orderRef, upd);
      outcome = { alreadyPaid: false, orderCode: order.orderCode || '', qrisPayAmount: amount };
    });

    if (outcome.error === 'EXPIRED') return sendError(res, 'Kode unik sudah kedaluwarsa. Hubungi pemilik lewat CS AI, jangan bayar lagi.', 400, 'QRIS_EXPIRED');
    if (outcome.error === 'AMOUNT_MISMATCH') return sendError(res, 'Pembayaran belum bisa dicocokkan. Periksa nominal persis di layar pesanan, atau hubungi pemilik lewat CS AI.', 400, 'AMOUNT_MISMATCH');
    if (!outcome.alreadyPaid) {
      await logActivity(authCtx, 'payment_qris_auto_paid',
        `Pembayaran QRIS order ${outcome.orderCode || orderId} lunas otomatis (nominal persis cocok).`,
        { targetType: 'order', targetId: orderId, metadata: { orderCode: outcome.orderCode, source: 'otomatis' } });
    }
    return sendSuccess(res, { paid: true, alreadyPaid: outcome.alreadyPaid, paymentStatus: 'paid_verified' },
      outcome.alreadyPaid ? 'Pembayaran ini sudah lunas.' : 'Pembayaran cocok, pesananmu lunas otomatis.');
  } catch (err) {
    if (err.code === 'NOT_FOUND') return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
    if (err.code === 'FORBIDDEN') return sendError(res, 'Akses ditolak. Bukan pesanan Anda.', 403, 'FORBIDDEN');
    if (err.code === 'CLAIM_LIMIT') return sendError(res, 'Klaim sudah 3 kali. Hubungi pemilik lewat CS AI supaya dicek manual.', 429, 'CLAIM_LIMIT');
    if (err.code === 'EXPIRED') return sendError(res, 'Kode unik sudah kedaluwarsa. Hubungi pemilik lewat CS AI, jangan bayar lagi.', 400, 'QRIS_EXPIRED');
    if (err.code === 'AMOUNT_MISMATCH') return sendError(res, `Nominal tidak cocok dengan kode unik pesanan ini. Periksa lagi nominal persisnya. Sisa percobaan: ${err.remaining}.`, 400, 'AMOUNT_MISMATCH');
    if (err.code === 'NOT_AWAITING') return sendError(res, 'Pesanan ini tidak sedang menunggu pembayaran QRIS.', 400, 'NOT_AWAITING');
    return sendError(res, 'Gagal memeriksa pembayaran. Coba lagi.', 500, 'QRIS_CLAIM_ERROR');
  }
};
