const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText } = require('../_lib/securityGuard');
const { logActivity } = require('../shared/activity-log');

function buildShortCode2L5D(serviceType, fallbackSeed) {
  const svc = String(serviceType || '').toLowerCase();
  let prefix = 'RO';
  if (svc === 'reangride' || svc === 'reangbike') prefix = 'RR';
  else if (svc === 'reangfood') prefix = 'RF';
  else if (svc === 'reangcar') prefix = 'RC';
  else if (svc === 'reangjastip') prefix = 'RJ';
  else if (svc === 'reangexpress') prefix = 'RE';
  else if (svc === 'reangbelanja' || svc === 'reangmart') prefix = 'RB';

  const existing = String(fallbackSeed || '').replace(/-/g, '').trim().toUpperCase();
  if (/^(RR|RF|RC|RJ|RE|RB|RO)\d{5}$/.test(existing)) {
    return existing;
  }
  const digits = existing.replace(/\D/g, '');
  if (digits.length >= 5) {
    return prefix + digits.slice(-5);
  }
  const num = Math.floor(10000 + Math.random() * 90000);
  return prefix + String(num);
}

module.exports = async function handler(req, res) {
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  const { uid } = authCtx;

  try {
    if (req.method === 'GET') {
      const orderId = sanitizeText(req.query?.orderId, 60);
      if (orderId) {
        const snap = await db.collection('orders').doc(orderId).get();
        if (!snap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
        const data = snap.data();
        if (data.customerId !== uid) {
          return sendError(res, 'Akses ditolak. Bukan pesanan Anda.', 403, 'FORBIDDEN');
        }
        return sendSuccess(res, { order: { id: snap.id, ...data } });
      }

      const snap = await db.collection('orders')
        .where('customerId', '==', uid)
        .limit(40)
        .get();

      

      

      const orders = snap.docs
        .map(d => { const rawD = d.data() || {}; return { id: d.id, ...rawD, orderCode: buildShortCode2L5D(rawD.serviceType || rawD.service, rawD.orderCode || d.id) }; })
        .sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));

      return sendSuccess(res, { orders });
    }

    if (req.method === 'POST') {
      const { action, orderId, reason, rating, review } = req.body || {};
      const cleanOrderId = sanitizeText(orderId, 60);
      if (!cleanOrderId) return sendError(res, 'ID pesanan wajib diisi.', 400, 'BAD_REQUEST');

      const orderRef = db.collection('orders').doc(cleanOrderId);
      const snap = await orderRef.get();
      if (!snap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
      const data = snap.data();

      if (data.customerId !== uid) {
        return sendError(res, 'Akses ditolak. Bukan pesanan Anda.', 403, 'FORBIDDEN');
      }

      if (action === 'cancel_order') {
        const cancellable = ['searching_driver', 'driver_assigned'];
        if (!cancellable.includes(data.status)) {
          return sendError(res, 'Pesanan sudah dalam proses pengantaran/belanja dan tidak dapat dibatalkan.', 400, 'CANNOT_CANCEL');
        }
        await orderRef.update({
          status: 'cancelled',
          cancelReason: sanitizeText(reason || 'Dibatalkan oleh pelanggan', 200),
          cancelledBy: 'customer',
          updatedAt: FieldValue.serverTimestamp()
        });
        await logActivity(authCtx, 'order_cancelled',
          `Membatalkan order ${data.orderCode || cleanOrderId}.`,
          { targetType: 'order', targetId: cleanOrderId, metadata: { orderCode: data.orderCode || '', serviceType: data.serviceType || '' } });
        return sendSuccess(res, { cancelled: true });
      }

      if (action === 'rate_driver') {
        if (data.status !== 'completed') {
          return sendError(res, 'Penilaian hanya dapat diberikan setelah perjalanan selesai.', 400, 'NOT_COMPLETED');
        }
        const stars = Math.max(1, Math.min(5, Number(rating || 5)));
        await orderRef.update({
          customerRating: stars,
          customerReview: sanitizeText(review, 300),
          ratedAt: FieldValue.serverTimestamp()
        });
        
      const targetDriverId = data.driverId || data.driverUid || (data.driverSnapshot && (data.driverSnapshot.driverId || data.driverSnapshot.uid)) || null;
      if (targetDriverId) {
        const driverRef = db.collection('drivers').doc(String(targetDriverId));
        const driverSnap = await driverRef.get();
        if (driverSnap.exists) {
          const dData = driverSnap.data() || {};
          const prevCount = Math.max(0, Number(dData.ratingCount || dData.totalRatings || 0));
          const prevAvg = Math.max(0, Number(dData.rating || dData.avgRating || 5));
          const nextCount = prevCount + 1;
          const nextAvg = Number((((prevAvg * prevCount) + stars) / nextCount).toFixed(2));
          await driverRef.update({
            rating: nextAvg,
            avgRating: nextAvg,
            ratingCount: nextCount,
            totalRatings: nextCount,
            lastRatedAt: FieldValue.serverTimestamp()
          });
        }
      }

          await logActivity(authCtx, 'driver_rated',
            `Memberi penilaian ${stars} bintang untuk order ${data.orderCode || cleanOrderId}.`,
            { targetType: 'order', targetId: cleanOrderId, metadata: { stars, driverId: targetDriverId || '' } });
          return sendSuccess(res, { rated: true, stars });
      }

      
        
function buildReportTicketCode() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp =
    String(now.getFullYear()) +
    pad(now.getMonth() + 1) +
    pad(now.getDate()) +
    pad(now.getHours()) +
    pad(now.getMinutes()) +
    pad(now.getSeconds());
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let rand = '';
  for (let i = 0; i < 4; i++) {
    rand += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return 'LPR' + stamp + rand;
}

        if (action === 'report_order') {
          const ticketCode = buildReportTicketCode();
          const cleanReason = sanitizeText(reason || req.body?.reportReason || req.body?.message || '', 500);
          if (!cleanReason) {
            return sendError(res, 'Alasan laporan wajib diisi.', 400, 'REPORT_REASON_REQUIRED');
          }
          const orderCodeVal = buildShortCode2L5D(data.serviceType || data.service, data.orderCode || cleanOrderId);
          const targetDriverId = data.driverId || data.driverUid || (data.driverSnapshot && (data.driverSnapshot.driverId || data.driverSnapshot.uid)) || null;
          const reportDoc = {
            ticketCode,
            orderId: cleanOrderId,
            orderCode: orderCodeVal,
            customerId: uid,
            customerName: sanitizeText(data.customerName || '', 100),
            driverId: targetDriverId,
            driverName: sanitizeText(data.driverName || (data.driverSnapshot && data.driverSnapshot.name) || '', 100),
            serviceType: data.serviceType || '',
            reason: cleanReason,
            status: 'open',
            createdAt: FieldValue.serverTimestamp()
          };
          const repRef = await db.collection('order_reports').add(reportDoc);
          await orderRef.update({
            hasReport: true,
            lastReportId: repRef.id,
            lastReportTicketCode: ticketCode,
            lastReportReason: cleanReason,
            reportedAt: FieldValue.serverTimestamp()
          });
          await logActivity(authCtx, 'order_reported',
            `Melaporkan order ${orderCodeVal} (tiket ${ticketCode}).`,
            { targetType: 'order_report', targetId: repRef.id, metadata: { orderId: cleanOrderId, ticketCode } });
          return sendSuccess(res, { reported: true, reportId: repRef.id, ticketCode, orderCode: orderCodeVal });
        }

        return sendError(res, 'Aksi tidak dikenali.', 400, 'UNKNOWN_ACTION');
    }

    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  } catch (err) {
    return sendError(res, err.message || 'Gagal memuat pesanan.', 500, 'SERVER_ERROR');
  }
};
