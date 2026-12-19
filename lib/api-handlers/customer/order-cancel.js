const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText } = require('../_lib/securityGuard');
const { logActivity } = require('../shared/activity-log');

const ALLOWED_REASONS = [
  'Salah menentukan titik jemput atau tujuan',
  'Waktu tunggu driver terlalu lama',
  'Ingin mengubah detail pesanan atau metode bayar',
  'Perubahan rencana mendadak'
];

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  const { uid } = authCtx;

  try {
    const body = req.body || {};
    const orderId = sanitizeText(body.orderId, 80);
    const reason = sanitizeText(body.reason, 160);

    if (!orderId) {
      return sendError(res, 'ID pesanan wajib disertakan.', 400, 'ORDER_ID_REQUIRED');
    }
    if (!reason || !ALLOWED_REASONS.includes(reason)) {
      return sendError(res, 'Pilih alasan pembatalan resmi terlebih dahulu.', 400, 'CANCEL_REASON_REQUIRED');
    }

    const orderRef = db.collection('orders').doc(orderId);
    const snap = await orderRef.get();
    if (!snap.exists) {
      return sendError(res, 'Pesanan tidak ditemukan.', 404, 'ORDER_NOT_FOUND');
    }

    const ord = snap.data() || {};
    if (ord.customerId !== uid) {
      return sendError(res, 'Anda tidak berhak membatalkan pesanan ini.', 403, 'FORBIDDEN_OWNER');
    }

    const st = ord.status || 'searching_driver';
    if (st === 'cancelled') {
      return sendSuccess(res, { orderId, status: 'cancelled', message: 'Pesanan sudah dibatalkan.' });
    }

    // Kunci pembatalan berdasarkan progres operasional (Standar PRD Grab)
    const nonCancellableStatuses = [
      'arrived_pickup',
      'cooking',
      'preparing',
      'shopping',
      'picked_up',
      'in_transit',
      'completed'
    ];
    if (nonCancellableStatuses.includes(st)) {
      return sendError(
        res,
        'Pesanan sudah diproses / driver sudah tiba. Pembatalan mandiri dikunci, silakan hubungi Admin Operasional.',
        403,
        'CANCEL_LOCKED_PROGRESS'
      );
    }

    // Jika driver sudah menerima order (driver_assigned), cek Grace Period maksimal 3 menit & barang jastip
    if (st === 'driver_assigned') {
      if (Array.isArray(ord.stops) && ord.stops.some(s => s.status === 'bought' || s.receiptVerified)) {
        return sendError(
          res,
          'Driver sudah membelanjakan barang titipan Anda. Pembatalan mandiri dikunci.',
          403,
          'JASTIP_ALREADY_BOUGHT'
        );
      }

      const assignedAtMs = ord.assignedAt?._seconds
        ? ord.assignedAt._seconds * 1000
        : ord.updatedAt?._seconds
        ? ord.updatedAt._seconds * 1000
        : 0;
      if (assignedAtMs > 0 && Date.now() - assignedAtMs > 3 * 60 * 1000) {
        return sendError(
          res,
          'Batas waktu toleransi pembatalan mandiri (3 menit setelah driver menerima) telah habis.',
          403,
          'GRACE_PERIOD_EXPIRED'
        );
      }
    }

    // Cek frekuensi pembatalan 24 jam terakhir (Maksimal 7x pembatalan per 24 jam)
    const dayAgoMs = Date.now() - 24 * 60 * 60 * 1000;
    const recentSnap = await db
      .collection('orders')
      .where('customerId', '==', uid)
      .where('status', '==', 'cancelled')
      .limit(10)
      .get();

    let cancelCount24h = 0;
    recentSnap.forEach(d => {
      const data = d.data() || {};
      if (data.cancelledBy === 'customer') {
        const cMs = data.cancelledAt?._seconds ? data.cancelledAt._seconds * 1000 : 0;
        if (cMs >= dayAgoMs) cancelCount24h += 1;
      }
    });

    if (cancelCount24h >= 7) {
      return sendError(
        res,
        'Batas maksimal pembatalan mandiri (7x dalam 24 jam) telah tercapai. Hubungi Admin Operasional.',
        429,
        'CANCEL_RATE_LIMIT'
      );
    }

    await orderRef.update({
      status: 'cancelled',
      cancelledBy: 'customer',
      cancelReason: reason,
      cancelledAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });

    await db.collection('audit_logs').add({
      action: 'CUSTOMER_ORDER_CANCELLED',
      actorUid: uid,
      orderId,
      previousStatus: st,
      reason,
      cancelCount24h: cancelCount24h + 1,
      createdAt: FieldValue.serverTimestamp()
    });

    await logActivity(authCtx, 'order_cancelled',
      `Membatalkan order ${ord.orderCode || orderId}. Alasan: ${reason}`,
      { targetType: 'order', targetId: orderId, metadata: { orderCode: ord.orderCode || '', serviceType: ord.serviceType || '' } });
    return sendSuccess(res, {
      orderId,
      status: 'cancelled',
      remainingDailyCancels: Math.max(0, 6 - cancelCount24h)
    });
  } catch (err) {
    return sendError(res, err.message || 'Gagal membatalkan pesanan.', 500, 'ORDER_CANCEL_ERROR');
  }
};
