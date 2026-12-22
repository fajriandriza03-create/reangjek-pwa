const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText } = require('../_lib/securityGuard');
const { logActivity } = require('../shared/activity-log');
const { isTalanganOrder, priceCapOf, finalTotalOf } = require('../shared/jastip-talangan');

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

// Serializer privasi pelanggan: nomor HP driver/pelanggan/penerima dan
// bukti bayar tidak dikirim balik ke HP. Chat dalam aplikasi saja.
// Kode terima paket (deliveryCode) SENGAJA ditampilkan di sini: handler
// ini hanya melayani pemilik order (customerId === uid), jadi kode hanya
// terlihat pengirim. Hash/salt/hitungan percobaan tetap disembunyikan.
const PRIVATE_ORDER_KEYS = [
  'driverPhone', 'customerPhone', 'recipientPhone', 'paymentProofUrl', 'transferProofHash', 'transferClaimedAmount',
  'deliveryCodeHash', 'deliveryCodeSalt', 'deliveryCodeAttempts', 'deliveryCodeAnomaly',
  // Hash foto struk tidak keluar; foto itu sendiri hanya untuk pemilik
  // (diisi terpisah pada GET satu order / shared/receipt-photo).
  'receiptPhotoHash', 'receiptPhotoUrl', 'receiptPhotoDataUrl'
];
function serializeCustomerOrder(data, id) {
  const clean = (v) => {
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === 'object' && v.constructor === Object) {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (!PRIVATE_ORDER_KEYS.includes(k)) out[k] = clean(val);
      }
      return out;
    }
    return v;
  };
  const out = clean(data || {});
  if (id) out.id = id;
  if (isTalanganOrder(data)) {
    // Kontrak talangan untuk frontend pelanggan.
    out.priceCap = priceCapOf(data);
    out.receiptStatus = data.receiptStatus || 'none';
    out.receiptTotal = data.receiptTotal ?? null;
    out.approvedReceiptTotal = data.approvedReceiptTotal ?? null;
    out.finalTotalAmount = finalTotalOf(data);
    out.provisionalFinalTotal = data.provisionalFinalTotal ?? null;
    out.estimatedTotalAmount = data.estimatedTotalAmount ??
      (Number(data.deliveryFee || 0) + out.priceCap);
    out.payOnDelivery = true;
    out.driverAdvance = true;
    out.hasReceiptPhoto = Boolean(data.receiptPhotoHash);
    out.receiptPhotoDataUrl = null; // diisi hanya pada GET satu order
  }
  return out;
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
        const order = serializeCustomerOrder(data, snap.id);
        // Foto struk hanya untuk pemilik order ini (handler sudah
        // memeriksa customerId === uid). Daftar order tidak memuat
        // foto agar respons tidak berat; pakai GET satu order atau
        // /api/shared/receipt-photo.
        if (isTalanganOrder(data) && data.receiptPhotoHash) {
          try {
            const photoSnap = await db.collection('receipt_photos_private')
              .doc(String(data.receiptPhotoHash)).get();
            if (photoSnap.exists && (photoSnap.data() || {}).orderId === snap.id) {
              order.receiptPhotoDataUrl = (photoSnap.data() || {}).dataUrl || null;
            }
          } catch (_) {}
        }
        return sendSuccess(res, { order });
      }

      const snap = await db.collection('orders')
        .where('customerId', '==', uid)
        .limit(40)
        .get();

      

      

      const orders = snap.docs
        .map(d => { const rawD = d.data() || {}; return { ...serializeCustomerOrder(rawD, d.id), orderCode: buildShortCode2L5D(rawD.serviceType || rawD.service, rawD.orderCode || d.id) }; })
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
        if (data.customerRating !== undefined && data.customerRating !== null) {
          return sendError(res, 'Pesanan ini sudah pernah dinilai.', 400, 'ALREADY_RATED');
        }
        const stars = Math.max(1, Math.min(5, Number(rating || 5)));
        const targetDriverId = data.driverId || data.driverUid || (data.driverSnapshot && (data.driverSnapshot.driverId || data.driverSnapshot.uid)) || null;

        try {
          // Transaksi sederhana: cek-ulang belum dinilai + tulis order +
          // perbarui rating driver atomik, supaya rating tidak dobel.
          // Rating disimpan di users/{driverId} dan driver_profiles/{driverId}
          // (koleksi lama 'drivers' tidak dipakai lagi, bisa kosong).
          await db.runTransaction(async (tx) => {
            const freshSnap = await tx.get(orderRef);
            if (!freshSnap.exists) throw new Error('ORDER_NOT_FOUND');
            const fresh = freshSnap.data();
            if (fresh.customerId !== uid) throw new Error('NOT_OWN_ORDER');
            if (fresh.status !== 'completed') throw new Error('NOT_COMPLETED');
            if (fresh.customerRating !== undefined && fresh.customerRating !== null) {
              throw new Error('ALREADY_RATED');
            }

            let userRef = null, profileRef = null, userExists = false, prevCount = 0, prevAvg = 5;
            if (targetDriverId) {
              userRef = db.collection('users').doc(String(targetDriverId));
              profileRef = db.collection('driver_profiles').doc(String(targetDriverId));
              const [userSnap, profileSnap] = await Promise.all([tx.get(userRef), tx.get(profileRef)]);
              userExists = userSnap.exists;
              const src = (userSnap.exists && userSnap.data()) ||
                          (profileSnap.exists && profileSnap.data()) || {};
              prevCount = Math.max(0, Number(src.ratingCount || src.totalRatings || 0));
              prevAvg = Math.max(0, Number(src.rating || src.avgRating || 5));
            }
            const nextCount = prevCount + 1;
            const nextAvg = Number((((prevAvg * prevCount) + stars) / nextCount).toFixed(2));
            const ratingFields = {
              rating: nextAvg,
              avgRating: nextAvg,
              ratingCount: nextCount,
              totalRatings: nextCount,
              lastRatedAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp()
            };

            tx.update(orderRef, {
              customerRating: stars,
              customerReview: sanitizeText(review, 300),
              ratedAt: FieldValue.serverTimestamp()
            });
            // users hanya di-update bila dokumennya ada (jangan membuat
            // dokumen user parsial); driver_profiles aman di-merge.
            if (userRef && userExists) tx.set(userRef, ratingFields, { merge: true });
            if (profileRef) tx.set(profileRef, ratingFields, { merge: true });
          });
        } catch (e) {
          const map = {
            ORDER_NOT_FOUND: ['Pesanan tidak ditemukan.', 404, 'NOT_FOUND'],
            NOT_OWN_ORDER: ['Akses ditolak. Bukan pesanan Anda.', 403, 'FORBIDDEN'],
            NOT_COMPLETED: ['Penilaian hanya dapat diberikan setelah perjalanan selesai.', 400, 'NOT_COMPLETED'],
            ALREADY_RATED: ['Pesanan ini sudah pernah dinilai.', 400, 'ALREADY_RATED']
          };
          const m = map[e.message];
          if (m) return sendError(res, m[0], m[1], m[2]);
          throw e;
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
