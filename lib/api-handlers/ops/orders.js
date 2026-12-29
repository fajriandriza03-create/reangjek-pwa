const { sendSuccess, sendError, methodNotAllowed } = require('../_lib/responseHelper');
const {
  db, FieldValue, requireOps, fail, parseLimit, sanitizeText, mapOrder,
  parseReason, activityDoc, codedError, isOpsCancelPaymentSafe, hasJastipSpent,
  KNOWN_ORDER_STATUSES, KNOWN_SERVICES, sortByNewest
} = require('./_shared');
const { canonicalStatusOf, statusPatch, driverIdOf, normalizeStatus } =
  require('../shared/order-status');
const { releasePromoInTransaction } = require('../shared/promos');
// Lepas kuota kupon sekali saja di transaksi pembatalan (flag
// promoReleasedAt di order menjaga jalur batal lain tidak melepas lagi).
async function promoReleasePatch(tx, order) {
  if (!order || !order.promoId || !order.promoCollection ||
      order.promoReleasedAt) return {};
  await releasePromoInTransaction(tx, db, FieldValue, {
    promoCollection: order.promoCollection,
    promoId: order.promoId,
    discountAmount: order.discountAmount,
    discountBearer: order.discountBearer
  });
  return { promoReleasedAt: FieldValue.serverTimestamp() };
}


/**
 * Pesanan Admin Operasional: baca tersamar + dua aksi aman.
 *
 * GET  /api/ops/orders?status=&service=&q=&limit=50
 * GET  /api/ops/orders?id=<orderId>
 *   Tanpa nominal, bukti bayar, kode unik/kode terima, nomor HP utuh,
 *   dan koordinat persis. Pencarian q hanya kode pesanan/toko/driver/
 *   pelanggan (bukan nomor HP, supaya tidak jadi alat menebak nomor).
 *   Tiap order membawa opsActions { canCancel, canReleaseDriver }
 *   sebagai petunjuk tombol UI; server tetap memeriksa ulang.
 *
 * POST /api/ops/orders { orderId, action, reason }   (reason WAJIB)
 *   action 'cancel_unassigned': batalkan order yang BELUM diambil driver
 *     (waiting_resto/searching_driver, tanpa driver) dan belum ada uang
 *     masuk (tunai/talangan/bukti ditolak). QRIS/transfer menunggu atau
 *     sudah sah ditolak: pengembalian uang wilayah Super Admin.
 *   action 'release_driver': lepas driver dari order macet
 *     (driver_assigned/driver_arrived) kembali ke searching_driver,
 *     tanpa mengubah nominal/status bayar apa pun. Ditolak bila driver
 *     sudah membelanjakan titipan jastip atau order sudah berjalan jauh
 *     (picked_up/shopping_in_progress/on_the_way/terminal).
 *   Keduanya transaksi + guard status kanonis + activity_logs.
 *   Aksi lain (setujui uang/bukti, tugaskan driver tertentu, blokir,
 *   ubah tarif/peran) TIDAK ada di sini: khusus Super Admin.
 */

async function handleGet(req, res) {
  const query = req.query || {};
  const detailId = sanitizeText(query.id || '', 80);
  if (detailId) {
    const snap = await db.collection('orders').doc(detailId).get();
    if (!snap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
    return sendSuccess(res, { order: mapOrder(snap) });
  }

  const status = normalizeStatus(sanitizeText(query.status || '', 40)) || '';
  const service = sanitizeText(query.service || '', 30).toLowerCase();
  const q = sanitizeText(query.q || '', 80).toLowerCase();
  const limit = parseLimit(query.limit, 50, 100);
  const fetchLimit = (q || service || status) ? 200 : limit;

  let snap;
  if (status && KNOWN_ORDER_STATUSES.includes(status)) {
    // Sertakan varian huruf besar lama di field status; hasil akhir tetap
    // disaring status kanonisnya di memori.
    snap = await db.collection('orders')
      .where('status', 'in', [status, status.toUpperCase()])
      .limit(fetchLimit).get();
  } else {
    snap = await db.collection('orders').orderBy('createdAt', 'desc').limit(fetchLimit).get();
  }

  let orders = sortByNewest(snap.docs.map(mapOrder));
  if (status) orders = orders.filter((o) => o.status === status);
  if (service && KNOWN_SERVICES.includes(service)) {
    orders = orders.filter((o) => o.serviceType === service);
  }
  if (q) {
    orders = orders.filter((o) =>
      [o.orderCode, o.storeName, o.driverName, o.customerName, o.serviceName]
        .some((v) => String(v || '').toLowerCase().includes(q)));
  }
  orders = orders.slice(0, limit);
  return sendSuccess(res, {
    orders,
    count: orders.length,
    generatedAt: new Date().toISOString()
  });
}

async function handlePost(req, res, authCtx) {
  const body = req.body || {};
  const orderId = sanitizeText(body.orderId || body.id || '', 80);
  const action = sanitizeText(body.action || '', 40);
  const reason = parseReason(body);
  if (!orderId) return sendError(res, 'ID pesanan wajib diisi.', 400, 'ORDER_ID_REQUIRED');
  if (!['cancel_unassigned', 'release_driver'].includes(action)) {
    return sendError(res, 'Aksi tidak dikenali atau khusus Super Admin.', 400, 'UNKNOWN_ACTION');
  }
  if (!reason) {
    return sendError(res, 'Alasan wajib diisi (minimal 3 huruf) dan akan tercatat.', 400, 'REASON_REQUIRED');
  }

  const orderRef = db.collection('orders').doc(orderId);
  const logRef = db.collection('activity_logs').doc();

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) throw codedError('NOT_FOUND', 'Pesanan tidak ditemukan.', 404);
    const order = snap.data() || {};
    const status = canonicalStatusOf(order);
    const driverId = driverIdOf(order);
    const label = sanitizeText(order.orderCode || '', 30) || orderId;

    if (action === 'cancel_unassigned') {
      if (status === 'cancelled') {
        throw codedError('ALREADY_CANCELLED', 'Pesanan sudah dibatalkan sebelumnya.');
      }
      if (!['waiting_resto', 'searching_driver'].includes(status) || driverId) {
        throw codedError('CANNOT_CANCEL',
          'Pesanan sudah diambil driver atau berjalan jauh. Admin Ops hanya bisa membatalkan pesanan yang belum diambil driver; selebihnya hubungi Super Admin.');
      }
      if (hasJastipSpent(order)) {
        throw codedError('JASTIP_ALREADY_BOUGHT',
          'Titipan sudah dibelanjakan, pesanan tidak bisa dibatalkan Admin Ops.');
      }
      if (!isOpsCancelPaymentSafe(order)) {
        throw codedError('PAYMENT_NEEDS_SUPER_ADMIN',
          'Pembayaran pesanan ini sedang menunggu/sudah sah. Pembatalan yang menyangkut uang khusus Super Admin.');
      }
      const promoPatch = await promoReleasePatch(tx, order);
      tx.update(orderRef, {
        ...statusPatch('cancelled', FieldValue, order),
        ...promoPatch,
        driverId: null,
        cancelledBy: 'admin_ops',
        cancelReason: reason,
        cancelledAt: FieldValue.serverTimestamp(),
        opsCancelledBy: authCtx.uid,
        updatedAt: FieldValue.serverTimestamp()
      });
      tx.set(logRef, activityDoc(authCtx, 'ops_order_cancelled',
        `Membatalkan order ${label} yang belum diambil driver. Alasan: ${reason}`,
        'order', orderId, { orderCode: label, fromStatus: status, toStatus: 'cancelled' }));
      return { orderId, action, status: 'cancelled' };
    }

    // release_driver: kembali ke pencarian driver, uang tidak disentuh.
    if (!['driver_assigned', 'driver_arrived'].includes(status) || !driverId) {
      throw codedError('CANNOT_RELEASE',
        'Order ini tidak sedang dipegang driver pada tahap awal, jadi tidak bisa dilepas ke pencarian driver oleh Admin Ops.');
    }
    if (hasJastipSpent(order)) {
      throw codedError('JASTIP_ALREADY_BOUGHT',
        'Driver sudah membelanjakan titipan. Pelepasan order ini khusus Super Admin.');
    }
    tx.update(orderRef, {
      ...statusPatch('searching_driver', FieldValue, order),
      driverId: null,
      driverName: FieldValue.delete(),
      driverPhone: FieldValue.delete(),
      driverPlate: FieldValue.delete(),
      driverVehicle: FieldValue.delete(),
      driverSnapshot: FieldValue.delete(),
      driverLat: FieldValue.delete(),
      driverLng: FieldValue.delete(),
      acceptedAt: FieldValue.delete(),
      assignedAt: FieldValue.delete(),
      previousDriverId: driverId,
      opsReleaseReason: reason,
      opsReleasedBy: authCtx.uid,
      opsReleasedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    tx.set(logRef, activityDoc(authCtx, 'ops_order_released',
      `Melepas driver order ${label} kembali ke pencarian driver. Alasan: ${reason}`,
      'order', orderId, { orderCode: label, fromStatus: status, toStatus: 'searching_driver' }));
    return { orderId, action, status: 'searching_driver' };
  });

  return sendSuccess(res, result,
    action === 'cancel_unassigned'
      ? 'Pesanan dibatalkan dan alasannya tercatat.'
      : 'Driver dilepas, pesanan kembali dicarikan driver.');
}

module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) return methodNotAllowed(res, ['GET', 'POST']);
  const authCtx = await requireOps(req, res, { write: req.method === 'POST' });
  if (!authCtx) return;

  try {
    if (req.method === 'GET') return await handleGet(req, res);
    return await handlePost(req, res, authCtx);
  } catch (err) {
    if (err && err.code && err.statusCode) {
      return sendError(res, err.message, err.statusCode, err.code);
    }
    return fail(res, err, '[OPS_ORDERS_ERROR]');
  }
};
