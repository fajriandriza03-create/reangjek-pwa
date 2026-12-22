const { db } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText } = require('../_lib/securityGuard');
const { isTalanganOrder } = require('./jastip-talangan');

/**
 * GET /api/shared/receipt-photo?orderId=...  (POST { orderId } juga bisa)
 * Foto struk jastip/belanja HANYA untuk pelanggan pemilik order dan
 * super admin. Driver (termasuk penugasan), driver lain, resto, dan
 * admin ops ditolak 403. Foto diambil dari koleksi privat
 * receipt_photos_private/{hash}; hash tidak pernah dikirim ke klien.
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  }
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  try {
    const orderId = sanitizeText(req.query?.orderId || req.body?.orderId, 80);
    if (!orderId) return sendError(res, 'ID pesanan wajib disertakan.', 400, 'BAD_REQUEST');
    const snap = await db.collection('orders').doc(orderId).get();
    if (!snap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
    const order = snap.data() || {};
    const role = (authCtx.user && authCtx.user.role) || 'customer';
    const isOwner = order.customerId === authCtx.uid;
    if (!isOwner && role !== 'super_admin') {
      return sendError(res, 'Foto struk hanya untuk pelanggan pemilik dan super admin.', 403, 'FORBIDDEN');
    }
    if (!isTalanganOrder(order) || !order.receiptPhotoHash) {
      return sendError(res, 'Foto struk belum ada untuk pesanan ini.', 404, 'RECEIPT_NOT_FOUND');
    }
    const photoSnap = await db.collection('receipt_photos_private')
      .doc(String(order.receiptPhotoHash)).get();
    if (!photoSnap.exists) {
      return sendError(res, 'Foto struk tidak ditemukan.', 404, 'RECEIPT_NOT_FOUND');
    }
    const photo = photoSnap.data() || {};
    if (photo.orderId !== orderId) {
      return sendError(res, 'Foto struk tidak ditemukan.', 404, 'RECEIPT_NOT_FOUND');
    }
    return sendSuccess(res, {
      orderId,
      receiptStatus: order.receiptStatus || 'none',
      receiptTotal: order.receiptTotal ?? null,
      receiptPhotoDataUrl: photo.dataUrl || ''
    });
  } catch (err) {
    return sendError(res, 'Gagal memuat foto struk. Coba lagi.', 500, 'RECEIPT_PHOTO_ERROR');
  }
};
