const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText } = require('../_lib/securityGuard');
const { logActivity, rupiah } = require('../shared/activity-log');
const {
  isTalanganOrder, priceCapOf, receiptApproved, finalTotalOf,
  clearedPaymentCodeFields, issueFinalPaymentCode
} = require('../shared/jastip-talangan');
const {
  canonicalStatusOf, driverIdOf, statusPatch, cleanupPatch
} = require('../shared/order-status');

/**
 * POST /api/customer/receipt-approve { orderId, action }
 * Hanya pelanggan pemilik order.
 *
 * action approve_receipt: setujui total struk yang melebihi batas.
 *   Total akhir = ongkir + struk terkunci; kode unik QRIS/transfer
 *   diterbitkan untuk total akhir (TTL 5 menit). Driver baru boleh
 *   antar setelah ini.
 * action reject_receipt: tolak struk melebihi batas. Order berhenti
 *   tercatat (cancelled, alasan struk melebihi batas) tanpa kredit
 *   dompet driver. Talangan driver yang sudah keluar tercatat di log
 *   untuk tindak lanjut pemilik.
 * action issue_payment_code: terbitkan / terbitkan ulang kode unik
 *   QRIS/transfer setelah total akhir pasti (mis. kode 5 menit
 *   kedaluwarsa sebelum driver sampai, atau transfer ditolak admin).
 *   Kode yang masih berlaku dikembalikan apa adanya.
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  }
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  const role = (authCtx.user && authCtx.user.role) || 'customer';
  if (!['customer', 'super_admin'].includes(role)) {
    return sendError(res, 'Hanya pelanggan pemilik yang bisa menyetujui struk.', 403, 'FORBIDDEN');
  }

  try {
    const orderId = sanitizeText(req.body?.orderId, 80);
    const rawAction = sanitizeText(req.body?.action, 40) || (req.body?.approve===true?'approve_receipt':req.body?.approve===false?'reject_receipt':'');
    const action = { approve: 'approve_receipt', reject: 'reject_receipt' }[rawAction] || rawAction;
    if (!orderId) return sendError(res, 'ID pesanan wajib disertakan.', 400, 'BAD_REQUEST');
    if (!['approve_receipt', 'reject_receipt', 'issue_payment_code'].includes(action)) {
      return sendError(res, 'Aksi tidak dikenali.', 400, 'UNKNOWN_ACTION');
    }

    const orderRef = db.collection('orders').doc(orderId);

    if (action === 'issue_payment_code') {
      const snap = await orderRef.get();
      if (!snap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
      const order = snap.data() || {};
      if (order.customerId !== authCtx.uid) {
        return sendError(res, 'Akses ditolak. Bukan pesanan Anda.', 403, 'FORBIDDEN');
      }
      if (!isTalanganOrder(order)) {
        return sendError(res, 'Pesanan ini bukan jastip/belanja talangan.', 400, 'NOT_TALANGAN');
      }
      if (!receiptApproved(order)) {
        return sendError(res, 'Total akhir belum pasti. Struk belum disetujui.', 400, 'RECEIPT_NOT_APPROVED');
      }
      if (order.paymentStatus === 'paid_verified') {
        return sendError(res, 'Pesanan ini sudah lunas.', 400, 'ALREADY_PAID');
      }
      if ((order.paymentMethod || 'cash') === 'cash') {
        return sendError(res, 'Pembayaran tunai saat antar, tidak ada kode pembayaran.', 400, 'CASH_NO_CODE');
      }
      if (['completed', 'cancelled'].includes(canonicalStatusOf(order))) {
        return sendError(res, 'Pesanan sudah selesai/dibatalkan.', 400, 'ORDER_CLOSED');
      }
      const issued = await issueFinalPaymentCode(db, FieldValue, orderId,
        { receiptPhotoHash: order.receiptPhotoHash });
      if (!issued.issued && issued.reason !== 'STILL_VALID') {
        return sendError(res, 'Kode pembayaran belum bisa diterbitkan. Coba lagi sebentar.', 400, 'PAYMENT_CODE_FAILED');
      }
      if (issued.issued) {
        await logActivity(authCtx, 'payment_code_issued',
          `Kode pembayaran total akhir order ${order.orderCode || orderId} diterbitkan.`,
          { targetType: 'order', targetId: orderId,
            metadata: { orderCode: order.orderCode || '', amount: issued.finalTotalAmount } });
      }
      const fresh = (await orderRef.get()).data() || {};
      return sendSuccess(res, {
        paymentStatus: fresh.paymentStatus,
        finalTotalAmount: finalTotalOf(fresh),
        qrisUniqueCode: Number(fresh.qrisUniqueCode || 0) || null,
        qrisPayAmount: Number(fresh.qrisPayAmount || 0) || null,
        qrisExpiresAt: fresh.qrisExpiresAt || null,
        transferUniqueCode: Number(fresh.transferUniqueCode || 0) || null,
        transferPayAmount: Number(fresh.transferPayAmount || 0) || null,
        transferExpiresAt: fresh.transferExpiresAt || null
      }, 'Kode pembayaran siap. Bayar nominal persis dalam 5 menit.');
    }

    let outcome;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(orderRef);
      if (!snap.exists) { const e = new Error('NOT_FOUND'); e.code = 'NOT_FOUND'; throw e; }
      const order = snap.data() || {};
      if (order.customerId !== authCtx.uid) { const e = new Error('FORBIDDEN'); e.code = 'FORBIDDEN'; throw e; }
      if (!isTalanganOrder(order)) { const e = new Error('NOT_TALANGAN'); e.code = 'NOT_TALANGAN'; throw e; }
      if (order.receiptStatus !== 'awaiting_customer_approval') {
        outcome = { error: 'NOT_AWAITING_APPROVAL', receiptStatus: order.receiptStatus || 'none' };
        return;
      }
      const receiptTotal = Number(order.receiptTotal || 0);
      const priceCap = priceCapOf(order);
      const ongkir = Number(order.deliveryFee || 0);
      const discount = Math.min(ongkir, Math.max(0, Number(order.discountAmount || 0)));
      const finalTotal = ongkir - discount + receiptTotal;

      if (action === 'approve_receipt') {
        tx.update(orderRef, {
          ...cleanupPatch(order, FieldValue),
          receiptStatus: 'approved_customer',
          approvedReceiptTotal: receiptTotal,
          receiptApprovedAt: FieldValue.serverTimestamp(),
          receiptApprovedBy: authCtx.uid,
          finalTotalAmount: finalTotal,
          totalAmount: finalTotal,
          finalGrandTotal: finalTotal,
          paymentStatus: 'pay_on_delivery',
          updatedAt: FieldValue.serverTimestamp()
        });
        outcome = { approved: true, orderCode: order.orderCode || '', receiptTotal,
          priceCap, finalTotal, paymentMethod: order.paymentMethod || 'cash',
          receiptPhotoHash: order.receiptPhotoHash };
      } else {
        tx.update(orderRef, {
          ...clearedPaymentCodeFields(FieldValue),
          receiptStatus: 'rejected_customer',
          approvedReceiptTotal: null,
          finalTotalAmount: null,
          receiptRejectedAt: FieldValue.serverTimestamp(),
          receiptRejectedBy: authCtx.uid,
          ...statusPatch('cancelled', FieldValue, order),
          cancelReason: 'Struk melebihi batas harga',
          cancelledBy: 'customer',
          cancelledAt: FieldValue.serverTimestamp(),
          paymentStatus: 'cancelled_no_payment',
          updatedAt: FieldValue.serverTimestamp()
        });
        outcome = { approved: false, orderCode: order.orderCode || '', receiptTotal,
          priceCap, driverId: driverIdOf(order) || '' };
      }
    });

    if (outcome.error === 'NOT_AWAITING_APPROVAL') {
      return sendError(res, 'Struk pesanan ini tidak sedang menunggu persetujuan.', 400, 'NOT_AWAITING_APPROVAL');
    }

    if (outcome.approved) {
      let payment = null;
      if (outcome.paymentMethod !== 'cash') {
        payment = await issueFinalPaymentCode(db, FieldValue, orderId,
          { receiptPhotoHash: outcome.receiptPhotoHash });
      }
      await logActivity(authCtx, 'receipt_approved_customer',
        `Menyetujui struk ${rupiah(outcome.receiptTotal)} (batas ${rupiah(outcome.priceCap)}) pada order ${outcome.orderCode || orderId}. Total akhir ${rupiah(outcome.finalTotal)}.`,
        { targetType: 'order', targetId: orderId,
          metadata: { orderCode: outcome.orderCode, amount: outcome.receiptTotal,
            priceCap: outcome.priceCap, finalTotal: outcome.finalTotal } });
      return sendSuccess(res, {
        receiptStatus: 'approved_customer',
        receiptTotal: outcome.receiptTotal,
        priceCap: outcome.priceCap,
        finalTotalAmount: outcome.finalTotal,
        paymentStatus: payment && (payment.issued || payment.reason === 'STILL_VALID')
          ? payment.paymentStatus : 'pay_on_delivery'
      }, 'Struk disetujui. Driver akan mengantar, bayar total akhir saat antar.');
    }

    await logActivity(authCtx, 'receipt_rejected_customer',
      `Menolak struk ${rupiah(outcome.receiptTotal)} (batas ${rupiah(outcome.priceCap)}) pada order ${outcome.orderCode || orderId}. Order berhenti tanpa kredit driver.`,
      { targetType: 'order', targetId: orderId,
        metadata: { orderCode: outcome.orderCode, amount: outcome.receiptTotal,
          priceCap: outcome.priceCap, driverId: outcome.driverId } });
    return sendSuccess(res, {
      receiptStatus: 'rejected_customer',
      status: 'cancelled',
      cancelReason: 'Struk melebihi batas harga'
    }, 'Struk ditolak. Pesanan berhenti dan tercatat.');
  } catch (err) {
    if (err.code === 'NOT_FOUND') return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
    if (err.code === 'FORBIDDEN') return sendError(res, 'Akses ditolak. Bukan pesanan Anda.', 403, 'FORBIDDEN');
    if (err.code === 'NOT_TALANGAN') return sendError(res, 'Pesanan ini bukan jastip/belanja talangan.', 400, 'NOT_TALANGAN');
    return sendError(res, 'Gagal memproses persetujuan struk. Coba lagi.', 500, 'RECEIPT_APPROVE_ERROR');
  }
};
