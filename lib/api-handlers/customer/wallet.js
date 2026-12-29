const { db } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { canonicalStatusOf } = require('../shared/order-status');

/**
 * GET /api/customer/wallet — dompet konsumen BACA SAJA dari data asli:
 * saldo users.walletBalance, poin users.rewardPoints, voucher = promo
 * aktif, aktivitas = order milik sendiri. Top-up/transfer/tarik tunai
 * TIDAK dibuat di sini: itu uang nyata, butuh keputusan Yuti dulu.
 * Serializer daftar-putih: bukti bayar (termasuk paymentProofUrl lama),
 * kode unik, dan hash bukti tidak pernah keluar dari endpoint ini.
 */
function toMs(v) {
  if (!v) return 0;
  if (typeof v.toDate === 'function') return v.toDate().getTime();
  if (typeof v === 'number') return v;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
}

/** Murni: satu baris aktivitas dompet dari dokumen order (daftar-putih). */
function activityOf(docId, o) {
  const order = o || {};
  const discountAmount = Math.max(0, Number(order.discountAmount || 0));
  return {
    orderId: docId,
    orderCode: sanitizeText(order.orderCode || '', 30),
    serviceType: sanitizeText(order.serviceType || order.service || '', 30),
    status: sanitizeText(canonicalStatusOf(order) || '', 40),
    paymentMethod: sanitizeText(order.paymentMethod || '', 30),
    paymentStatus: sanitizeText(order.paymentStatus || '', 40),
    totalAmount: Number(order.totalAmount || order.total || order.grandTotal || 0),
    discountAmount,
    // Diskon tercatat ditanggung platform kecuali order mencatat lain.
    discountBearer: discountAmount > 0
      ? sanitizeText(order.discountBearer || 'platform', 30)
      : '',
    createdAt: toMs(order.createdAt) ? new Date(toMs(order.createdAt)).toISOString() : null
  };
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
    const activity = ordersSnap.docs
      .map((doc) => activityOf(doc.id, doc.data() || {}))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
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
module.exports.activityOf = activityOf;
