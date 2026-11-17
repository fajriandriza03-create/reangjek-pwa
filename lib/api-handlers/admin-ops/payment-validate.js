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
 * Validasi Pembayaran Transfer Bank (TF) & QRIS Pelanggan
 * Dapat diakses oleh role: admin_ops & super_admin (Otoritas Master)
 * GET  /api/admin-ops/payment-validate -> Ambil antrean bukti bayar TF/QRIS
 * POST /api/admin-ops/payment-validate -> Approve / Reject bukti pembayaran
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['admin_ops', 'super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'ops_payval', maxRequests: 60, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  if (req.method === 'GET') {
    const statusFilter = sanitizeText(req.query.status || 'PENDING_VERIFY', 30);

    let queryRef = db.collection('orders')
      .where('paymentMethod', 'in', ['TF', 'QRIS'])
      .limit(100);

    const snap = await queryRef.get();
    let list = snap.docs.map((doc) => ({ orderId: doc.id, ...doc.data() }));

    if (statusFilter && statusFilter !== 'ALL') {
      list = list.filter((item) => item.paymentStatus === statusFilter);
    }

    // Urutkan terbaru di atas
    list.sort((a, b) => {
      const secA = a.createdAt?._seconds || 0;
      const secB = b.createdAt?._seconds || 0;
      return secB - secA;
    });

    return sendSuccess(res, { orders: list });
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const orderId = sanitizeText(body.orderId || '', 80);
    const decision = body.decision; // 'VERIFIED' | 'REJECTED'
    const rejectReason = sanitizeText(body.rejectReason || '', 200);

    if (!orderId || !['VERIFIED', 'REJECTED'].includes(decision)) {
      return sendError(res, 'Order ID dan keputusan (VERIFIED/REJECTED) wajib diisi.', 400, 'INVALID_DECISION');
    }

    const orderRef = db.collection('orders').doc(orderId);
    const orderSnap = await orderRef.get();

    if (!orderSnap.exists) {
      return sendError(res, 'Pesanan tidak ditemukan.', 404, 'ORDER_NOT_FOUND');
    }

    const order = orderSnap.data();
    if (!['TF', 'QRIS'].includes(order.paymentMethod)) {
      return sendError(res, 'Pesanan tunai (CASH) tidak memerlukan validasi transfer.', 400, 'NOT_NON_CASH');
    }

    const updates = {
      paymentStatus: decision,
      paymentVerifiedBy: authCtx.uid,
      paymentVerifiedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    };

    if (decision === 'VERIFIED') {
      // Teruskan pesanan ke antrean Driver atau Dapur Resto
      if (['REANG_FOOD', 'REANG_MART'].includes(order.serviceType) && order.restoId) {
        updates.orderStatus = 'WAITING_RESTO';
      } else {
        updates.orderStatus = 'SEARCHING_DRIVER';
      }
    } else {
      updates.paymentRejectReason = rejectReason || 'Bukti transfer/QRIS tidak valid atau nominal tidak sesuai.';
    }

    await orderRef.update(updates);

    await db.collection('audit_logs').add({
      actorUid: authCtx.uid,
      action: `PAYMENT_${decision}`,
      target: `Order #${orderId} (${order.paymentMethod} - Rp${order.totalAmount})`,
      ip: getClientIp(req),
      timestamp: FieldValue.serverTimestamp()
    });

    return sendSuccess(
      res,
      { orderId, paymentStatus: decision, orderStatus: updates.orderStatus || order.orderStatus },
      decision === 'VERIFIED'
        ? 'Pembayaran tervalidasi! Pesanan diteruskan ke mitra Indramayu.'
        : 'Bukti pembayaran ditolak. Pelanggan diminta mengunggah ulang.'
    );
  }
};
