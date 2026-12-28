const { sendSuccess, sendError, methodNotAllowed } = require('../_lib/responseHelper');
const {
  db, requireOps, fail, parseLimit, sanitizeText, mapOrder,
  KNOWN_ORDER_STATUSES, KNOWN_SERVICES, sortByNewest
} = require('./_shared');

/**
 * GET /api/ops/orders?status=&service=&q=&limit=50
 * GET /api/ops/orders?id=<orderId>
 * Monitoring pesanan Admin Operasional, baca-saja dan tersamar:
 * tanpa nominal, bukti bayar, kode unik/kode terima, dan nomor HP utuh.
 * Pencarian q hanya mencocokkan kode pesanan, toko, driver, pelanggan
 * (bukan nomor HP, supaya tidak jadi alat menebak nomor).
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const authCtx = await requireOps(req, res);
  if (!authCtx) return;

  try {
    const query = req.query || {};
    const detailId = sanitizeText(query.id || '', 80);
    if (detailId) {
      const snap = await db.collection('orders').doc(detailId).get();
      if (!snap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
      return sendSuccess(res, { order: mapOrder(snap) });
    }

    const status = sanitizeText(query.status || '', 40);
    const service = sanitizeText(query.service || '', 30).toLowerCase();
    const q = sanitizeText(query.q || '', 80).toLowerCase();
    const limit = parseLimit(query.limit, 50, 100);
    const fetchLimit = (q || service) ? 200 : limit;

    let snap;
    if (status && KNOWN_ORDER_STATUSES.includes(status)) {
      snap = await db.collection('orders').where('status', '==', status).limit(fetchLimit).get();
    } else {
      snap = await db.collection('orders').orderBy('createdAt', 'desc').limit(fetchLimit).get();
    }

    let orders = sortByNewest(snap.docs.map(mapOrder));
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
  } catch (err) {
    return fail(res, err, '[OPS_ORDERS_ERROR]');
  }
};
