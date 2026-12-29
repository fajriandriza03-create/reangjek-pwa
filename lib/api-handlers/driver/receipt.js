const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText } = require('../_lib/securityGuard');
const { logActivity, rupiah } = require('../shared/activity-log');
const {
  MAX_RECEIPT_TOTAL, isTalanganOrder, priceCapOf, parseReceiptImage,
  clearedPaymentCodeFields, issueFinalPaymentCode
} = require('../shared/jastip-talangan');
const { canonicalStatusOf, statusPatch } = require('../shared/order-status');

/**
 * POST /api/driver/receipt
 *   { orderId, receiptTotal, receiptPhotoDataUrl }
 * Alias diterima: totalStruk/actualSpentAmount, photoDataUrl.
 *
 * Driver penugasan mengunggah foto struk + total struk saat belanja di
 * toko (status driver_arrived / shopping_in_progress; unggah ulang juga
 * boleh saat on_the_way selama belum lunas/selesai, dan itu mereset
 * persetujuan + membatalkan kode pembayaran lama).
 *
 * - Foto dikompres di HP; server membatasi ~320KB, memeriksa magic
 *   bytes gambar, hash SHA-256 anti pakai ulang untuk order lain.
 *   Foto disimpan privat receipt_photos_private/{hash}; order hanya
 *   menyimpan hash. Foto hanya bisa dibuka pelanggan pemilik +
 *   super admin (shared/receipt-photo), bukan driver lain/resto.
 * - Total struk <= batas harga (priceCap): otomatis disetujui sistem,
 *   total akhir = ongkir + struk, kode QRIS/transfer diterbitkan.
 * - Total struk > batas: receiptStatus awaiting_customer_approval,
 *   driver tidak bisa antar/selesai sebelum pelanggan setuju
 *   (customer/receipt-approve). >150% batas ditandai anomali admin.
 * - Sudah lunas/selesai: struk terkunci, tidak bisa diubah.
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  }
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  const { uid, user } = authCtx;
  if ((user && user.role) !== 'driver') {
    return sendError(res, 'Hanya driver penugasan yang bisa mengunggah struk.', 403, 'FORBIDDEN');
  }

  try {
    const body = req.body || {};
    const orderId = sanitizeText(body.orderId, 80);
    if (!orderId) return sendError(res, 'ID pesanan wajib disertakan.', 400, 'BAD_REQUEST');
    const receiptTotal = Math.round(Number(
      body.receiptTotal ?? body.totalStruk ?? body.actualSpentAmount ?? body.receiptAmount));
    if (!Number.isFinite(receiptTotal) || receiptTotal <= 0 || receiptTotal > MAX_RECEIPT_TOTAL) {
      return sendError(res, 'Total struk wajib diisi dengan nominal wajar.', 400, 'RECEIPT_TOTAL_INVALID');
    }
    const photo = parseReceiptImage(
      body.receiptPhotoDataUrl || body.photoDataUrl || body.receiptPhotoUrl);
    if (!photo) {
      return sendError(res, 'Foto struk wajib berupa foto (maks 300KB). Unggah foto struk dulu ya.', 400, 'RECEIPT_PHOTO_REQUIRED');
    }

    const orderRef = db.collection('orders').doc(orderId);
    const photoRef = db.collection('receipt_photos_private').doc(photo.hash);
    let outcome;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(orderRef);
      if (!snap.exists) { const e = new Error('NOT_FOUND'); e.code = 'NOT_FOUND'; throw e; }
      const order = snap.data() || {};
      if (order.driverId !== uid && order.driverUid !== uid) { const e = new Error('FORBIDDEN'); e.code = 'FORBIDDEN'; throw e; }
      if (!isTalanganOrder(order)) { const e = new Error('NOT_TALANGAN'); e.code = 'NOT_TALANGAN'; throw e; }
      const currentStatus = canonicalStatusOf(order);
      if (currentStatus === 'completed' || currentStatus === 'cancelled' ||
          order.paymentStatus === 'paid_verified' ||
          order.paymentStatus === 'awaiting_transfer_verification' ||
          order.cashConfirmedAt) {
        outcome = { error: 'RECEIPT_LOCKED' }; return;
      }
      if (!['driver_arrived', 'shopping_in_progress', 'on_the_way'].includes(currentStatus)) {
        outcome = { error: 'STATUS_NOT_SHOPPING' }; return;
      }
      const pSnap = await tx.get(photoRef);
      if (pSnap.exists && (pSnap.data() || {}).orderId !== orderId) {
        outcome = { error: 'RECEIPT_PHOTO_REUSED' }; return;
      }

      const priceCap = priceCapOf(order);
      const overCap = receiptTotal > priceCap;
      const anomaly = priceCap > 0 && receiptTotal > Math.round(priceCap * 1.5);
      const ongkir = Number(order.deliveryFee || 0);
      const discount = Math.min(ongkir, Math.max(0, Number(order.discountAmount || 0)));
      const finalTotal = ongkir - discount + receiptTotal;
      const reupload = Boolean(order.receiptPhotoHash);

      if (!pSnap.exists) {
        tx.set(photoRef, {
          orderId, driverId: uid, customerId: order.customerId || '',
          hash: photo.hash, mime: photo.mime, bytes: photo.bytes,
          dataUrl: photo.dataUrl,
          createdAt: FieldValue.serverTimestamp()
        });
      }
      tx.update(orderRef, {
        // Sembuhkan status tidak sinkron + migrasi driverUid lama.
        ...statusPatch(currentStatus, FieldValue, order),
        driverId: uid,
        ...clearedPaymentCodeFields(FieldValue),
        receiptStatus: overCap ? 'awaiting_customer_approval' : 'approved_auto',
        receiptTotal,
        approvedReceiptTotal: overCap ? null : receiptTotal,
        receiptPhotoHash: photo.hash,
        receiptUploadedAt: FieldValue.serverTimestamp(),
        receiptUploadedBy: uid,
        receiptAnomaly: anomaly,
        receiptAnomalyReason: anomaly ? 'Total struk di atas 150% batas harga.' : '',
        provisionalFinalTotal: finalTotal,
        finalTotalAmount: overCap ? null : finalTotal,
        // Total yang ditampilkan mengikuti total akhir bila sudah pasti;
        // bila menunggu persetujuan, kembali ke info awal ongkir+batas.
        totalAmount: overCap ? ongkir + priceCap : finalTotal,
        finalGrandTotal: overCap ? ongkir + priceCap : finalTotal,
        paymentStatus: 'pay_on_delivery',
        cashConfirmedAt: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp()
      });
      outcome = {
        orderCode: order.orderCode || '', priceCap, overCap, anomaly,
        finalTotal: overCap ? null : finalTotal,
        provisionalFinalTotal: finalTotal, reupload,
        paymentMethod: order.paymentMethod || 'cash'
      };
    });

    if (outcome.error === 'RECEIPT_LOCKED') {
      return sendError(res, 'Struk sudah terkunci karena pesanan lunas/selesai.', 400, 'RECEIPT_LOCKED');
    }
    if (outcome.error === 'STATUS_NOT_SHOPPING') {
      return sendError(res, 'Struk hanya bisa diunggah saat belanja di toko.', 400, 'STATUS_NOT_SHOPPING');
    }
    if (outcome.error === 'RECEIPT_PHOTO_REUSED') {
      return sendError(res, 'Foto struk ini sudah dipakai untuk pesanan lain. Unggah struk pesanan ini.', 400, 'RECEIPT_PHOTO_REUSED');
    }

    // Struk disetujui otomatis: terbitkan kode QRIS/transfer total akhir.
    let payment = null;
    if (!outcome.overCap && outcome.paymentMethod !== 'cash') {
      payment = await issueFinalPaymentCode(db, FieldValue, orderId,
        { receiptPhotoHash: photo.hash });
    }

    await logActivity(authCtx,
      outcome.overCap ? 'receipt_awaiting_approval' : 'receipt_auto_approved',
      outcome.overCap
        ? `Mengunggah struk ${rupiah(receiptTotal)} melebihi batas ${rupiah(outcome.priceCap)} pada order ${outcome.orderCode || orderId}, menunggu persetujuan pelanggan.`
        : `Mengunggah struk ${rupiah(receiptTotal)} pada order ${outcome.orderCode || orderId}, disetujui otomatis (dalam batas).`,
      { targetType: 'order', targetId: orderId,
        metadata: { orderCode: outcome.orderCode, amount: receiptTotal,
          priceCap: outcome.priceCap, anomaly: outcome.anomaly,
          reupload: outcome.reupload } });

    return sendSuccess(res, {
      receiptStatus: outcome.overCap ? 'awaiting_customer_approval' : 'approved_auto',
      receiptTotal,
      priceCap: outcome.priceCap,
      needsCustomerApproval: outcome.overCap,
      receiptAnomaly: outcome.anomaly,
      finalTotalAmount: outcome.finalTotal,
      provisionalFinalTotal: outcome.provisionalFinalTotal,
      paymentStatus: payment && (payment.issued || payment.reason === 'STILL_VALID')
        ? payment.paymentStatus : 'pay_on_delivery'
    }, outcome.overCap
      ? 'Struk terkirim. Total melebihi batas, menunggu persetujuan pelanggan sebelum antar.'
      : 'Struk diterima. Total akhir sudah pasti, silakan antar.');
  } catch (err) {
    if (err.code === 'NOT_FOUND') return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
    if (err.code === 'FORBIDDEN') return sendError(res, 'Bukan pesanan Anda.', 403, 'FORBIDDEN');
    if (err.code === 'NOT_TALANGAN') return sendError(res, 'Pesanan ini bukan jastip/belanja talangan.', 400, 'NOT_TALANGAN');
    return sendError(res, 'Gagal mengunggah struk. Coba lagi.', 500, 'RECEIPT_UPLOAD_ERROR');
  }
};
