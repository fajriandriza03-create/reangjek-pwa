const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { requireSuperAdmin, writeAdminLog, tsToIso, fail } = require('./_shared');

/**
 * GET  /api/admin/orders?status=searching_driver&limit=50 — daftar order terbaru (tanpa foto bukti bayar).
 * POST /api/admin/orders { orderId, action: 'cancel_order' | 'verify_payment' | 'reject_payment', reason? }
 * Aksi tulis terbatas dan tercatat di admin_logs.
 */
const KNOWN_STATUSES = ['searching_driver', 'driver_assigned', 'completed', 'cancelled'];

function mapOrder(doc) {
  const d = doc.data() || {};
  return {
    id: doc.id,
    orderCode: d.orderCode || '',
    serviceType: d.serviceType || '',
    serviceName: d.serviceName || '',
    status: d.status || '',
    orderStatus: d.orderStatus || '',
    customerName: d.customerName || '',
    customerPhone: d.customerPhone || '',
    driverId: d.driverId || d.driverUid || null,
    driverName: d.driverName || (d.driverSnapshot && d.driverSnapshot.name) || '',
    storeName: d.storeName || '',
    pickupAddress: (d.pickup && d.pickup.address) || '',
    dropoffAddress: (d.dropoff && d.dropoff.address) || '',
    distanceKm: Number(d.distanceKm || 0),
    totalAmount: Number(d.totalAmount || d.finalGrandTotal || 0),
    paymentMethod: d.paymentMethod || '',
    paymentStatus: d.paymentStatus || '',
    hasReport: Boolean(d.hasReport),
    createdAt: tsToIso(d.createdAt),
    updatedAt: tsToIso(d.updatedAt)
  };
}

module.exports = async function handler(req, res) {
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    if (req.method === 'GET') {
      const status = sanitizeText(req.query?.status || '', 40);
      let limit = Number(req.query?.limit || 50);
      if (!Number.isFinite(limit)) limit = 50;
      limit = Math.max(1, Math.min(100, Math.floor(limit)));

      let snap;
      if (status && KNOWN_STATUSES.includes(status)) {
        snap = await db.collection('orders').where('status', '==', status).limit(limit).get();
      } else {
        snap = await db.collection('orders').orderBy('createdAt', 'desc').limit(limit).get();
      }
      const orders = snap.docs.map(mapOrder)
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      return sendSuccess(res, { orders, count: orders.length });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      const orderId = sanitizeText(body.orderId || '', 80);
      const action = sanitizeText(body.action || '', 40);
      if (!orderId) return sendError(res, 'ID pesanan wajib diisi.', 400, 'BAD_REQUEST');

      const orderRef = db.collection('orders').doc(orderId);
      const snap = await orderRef.get();
      if (!snap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
      const order = snap.data() || {};
      const label = order.orderCode || orderId;

      if (action === 'cancel_order') {
        if (!['searching_driver', 'driver_assigned'].includes(order.status)) {
          return sendError(res, 'Pesanan dengan status ini tidak bisa dibatalkan dari panel.', 400, 'CANNOT_CANCEL');
        }
        await orderRef.update({
          status: 'cancelled',
          orderStatus: 'CANCELLED',
          cancelReason: sanitizeText(body.reason || 'Dibatalkan oleh super admin', 200),
          cancelledBy: 'super_admin',
          updatedAt: FieldValue.serverTimestamp()
        });
        await writeAdminLog(authCtx, 'order_cancel', 'order', orderId, `Batalkan order ${label}`);
        return sendSuccess(res, { orderId, status: 'cancelled' }, 'Pesanan dibatalkan.');
      }

      if (action === 'verify_payment' || action === 'reject_payment') {
        if (order.paymentStatus !== 'proof_uploaded') {
          return sendError(res, 'Bukti pembayaran pesanan ini tidak sedang menunggu verifikasi.', 400, 'NOT_PENDING');
        }
        const paymentStatus = action === 'verify_payment' ? 'paid_verified' : 'proof_rejected';
        await orderRef.update({
          paymentStatus,
          paymentVerifiedBy: authCtx.uid,
          paymentVerifiedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });
        await writeAdminLog(
          authCtx,
          action === 'verify_payment' ? 'payment_verify' : 'payment_reject',
          'order',
          orderId,
          `${action === 'verify_payment' ? 'Setujui' : 'Tolak'} bukti pembayaran order ${label} (Rp ${Number(order.totalAmount || 0).toLocaleString('id-ID')})`
        );
        return sendSuccess(res, { orderId, paymentStatus }, 'Status pembayaran diperbarui.');
      }

      return sendError(res, 'Aksi tidak dikenali.', 400, 'UNKNOWN_ACTION');
    }

    return methodNotAllowed(res, ['GET', 'POST']);
  } catch (err) {
    return fail(res, err, '[ADMIN_ORDERS_ERROR]');
  }
};
