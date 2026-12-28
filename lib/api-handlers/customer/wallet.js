const { db } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');

/**
 * GET /api/customer/wallet — dompet konsumen BACA SAJA dari data asli:
 * saldo users.walletBalance, poin users.rewardPoints, voucher = promo
 * aktif, aktivitas = order milik sendiri. Top-up/transfer/tarik tunai
 * TIDAK dibuat di sini: itu uang nyata, butuh keputusan Yuti dulu.
 * Bukti bayar tidak pernah keluar dari endpoint ini.
 */
function toMs(v) {
  if (!v) return 0;
  if (typeof v.toDate === 'function') return v.toDate().getTime();
  if (typeof v === 'number') return v;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!checkRateLimit(req, res, { prefix: 'customer_wallet', maxRequests: 40, windowMs: 60000, uid: authCtx.uid })) return;
  try {
    const [userSnap, ordersSnap] = await Promise.all([
      db.collection('users').doc(authCtx.uid).get(),
      db.collection('orders').where('customerId', '==', authCtx.uid).limit(30).get()
    ]);
    const user = userSnap.exists ? (userSnap.data() || {}) : {};
    const activity = ordersSnap.docs.map((doc) => {
      const o = doc.data() || {};
      return {
        orderId: doc.id,
        orderCode: sanitizeText(o.orderCode || '', 30),
        serviceType: sanitizeText(o.serviceType || o.service || '', 30),
        status: sanitizeText(o.status || o.orderStatus || '', 40),
        paymentMethod: sanitizeText(o.paymentMethod || '', 30),
        paymentStatus: sanitizeText(o.paymentStatus || '', 40),
        totalAmount: Number(o.totalAmount || o.total || o.grandTotal || 0),
        createdAt: toMs(o.createdAt) ? new Date(toMs(o.createdAt)).toISOString() : null
      };
    }).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return sendSuccess(res, {
      balance: Number(user.walletBalance || 0),
      points: Number(user.rewardPoints || 0),
      // Voucher aktif diambil klien dari /api/shared/promos (satu sumber).
      activity,
      topUpAvailable: false
    });
  } catch (err) {
    console.error('[customer/wallet]', err && err.message);
    return sendError(res, 'Dompet gagal dimuat. Coba lagi sebentar.', 500, 'WALLET_ERROR');
  }
};
