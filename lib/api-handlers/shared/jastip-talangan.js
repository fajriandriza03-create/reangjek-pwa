const crypto = require('crypto');
const { allocateQrisCode } = require('./qris-code');

/**
 * Jastip / belanja talangan driver (keputusan Yuti):
 * "Driver talangi dulu, pelanggan bayar sesuai struk saat antar."
 *
 * - Ongkir pasti dari server; pelanggan wajib mengisi batas harga
 *   belanjaan (priceCap > 0). Total awal = ongkir + batas, hanya info.
 * - Kode unik QRIS/transfer TIDAK diterbitkan di awal. Kode baru terbit
 *   setelah total struk disetujui (otomatis bila <= batas, atau oleh
 *   pelanggan bila > batas), nominal = total akhir + kode, TTL 5 menit
 *   (shared/qris-code). Kode kedaluwarsa bisa diterbitkan ulang oleh
 *   pemilik lewat customer/receipt-approve action issue_payment_code.
 * - Total akhir = ongkir - diskon kupon (bila ada, hanya memotong
 *   ongkir) + total struk disetujui. Tanpa kupon: ongkir + struk.
 * - Dompet driver (QRIS/transfer lunas): kredit = ongkir bersih
 *   (snapshot komisi, komisi hanya dari ongkir) + total struk
 *   (penggantian talangan). Tunai: tidak kredit, driver sudah terima
 *   uang tunai sebesar total akhir.
 * - Foto struk privat di receipt_photos_private/{sha256}; order hanya
 *   menyimpan hash. Foto hanya untuk pelanggan pemilik + super admin.
 */

const MAX_RECEIPT_BYTES = 320 * 1024;
const MAX_RECEIPT_TOTAL = 10000000;

function isTalanganOrder(data) {
  if (!data) return false;
  return data.serviceType === 'reangjastip' || data.serviceType === 'reangbelanja' ||
    data.serviceKind === 'jastip' || data.serviceKind === 'belanja';
}

function priceCapOf(data) {
  const cap = Number(data?.priceCap ?? data?.shoppingBudgetMax ??
    data?.estimatedItemsTotal ?? data?.jastipEstimatedItemsTotal ?? 0);
  return Number.isFinite(cap) ? cap : 0;
}

function receiptApproved(data) {
  return data?.receiptStatus === 'approved_auto' ||
    data?.receiptStatus === 'approved_customer';
}

function approvedReceiptTotalOf(data) {
  if (!receiptApproved(data)) return null;
  const n = Number(data.approvedReceiptTotal ?? data.receiptTotal);
  return Number.isFinite(n) ? n : null;
}

function finalTotalOf(data) {
  const receipt = approvedReceiptTotalOf(data);
  if (receipt === null) return null;
  if (data.finalTotalAmount !== undefined && data.finalTotalAmount !== null) {
    const f = Number(data.finalTotalAmount);
    if (Number.isFinite(f)) return f;
  }
  const ongkir = Number(data.deliveryFee || 0);
  const discount = Math.min(ongkir, Math.max(0, Number(data.discountAmount || 0)));
  return ongkir - discount + receipt;
}

// Ongkir bersih driver: snapshot komisi order bila ada, selain itu
// perkiraan lama 85% dari ongkir (bukan dari total belanjaan).
function driverNetOngkirOf(data) {
  const snap = Number(data?.driverNetEarning);
  if (data?.driverNetEarning !== undefined && data?.driverNetEarning !== null &&
      Number.isFinite(snap)) return snap;
  return Math.round(Number(data?.deliveryFee || 0) * 0.85);
}

// Jumlah kredit dompet untuk pembayaran QRIS/transfer yang lunas.
// Talangan: ongkir bersih + penggantian talangan struk.
function walletCreditAmountOf(data) {
  if (isTalanganOrder(data)) {
    const receipt = approvedReceiptTotalOf(data) || 0;
    return driverNetOngkirOf(data) + receipt;
  }
  const snap = Number(data?.driverNetEarning);
  if (data?.driverNetEarning !== undefined && data?.driverNetEarning !== null &&
      Number.isFinite(snap)) return snap;
  return Math.round(Number(data?.totalAmount || 0) * 0.85);
}

function parseReceiptImage(dataUrl) {
  const m = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/
    .exec(String(dataUrl || ''));
  if (!m) return null;
  let buf;
  try { buf = Buffer.from(m[2], 'base64'); } catch (e) { return null; }
  if (!buf.length || buf.length > MAX_RECEIPT_BYTES) return null;
  const magicOk =
    (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) || // JPEG
    (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) || // PNG
    (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP');
  if (!magicOk) return null;
  return {
    mime: 'image/' + (m[1] === 'jpg' ? 'jpeg' : m[1]),
    bytes: buf.length,
    hash: crypto.createHash('sha256').update(buf).digest('hex'),
    dataUrl: String(dataUrl)
  };
}

function toMillis(v) {
  if (!v) return null;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v;
  if (typeof v === 'string') { const t = Date.parse(v); return isNaN(t) ? null : t; }
  if (v._seconds != null) return Number(v._seconds) * 1000;
  if (v.seconds != null) return Number(v.seconds) * 1000;
  return null;
}

// Field kode pembayaran yang harus dibatalkan bila struk berubah /
// persetujuan direset, supaya nominal lama tidak bisa diklaim.
function clearedPaymentCodeFields(FieldValue) {
  const del = FieldValue.delete();
  return {
    qrisUniqueCode: del, qrisPayAmount: del, qrisExpiresAt: del,
    qrisClaimAttempts: 0, qrisClaimLocked: false,
    transferUniqueCode: del, transferPayAmount: del, transferExpiresAt: del,
    transferProofHash: del, transferClaimedAmount: del
  };
}

/**
 * Terbitkan kode unik QRIS/transfer untuk total akhir yang sudah pasti.
 * Dipanggil setelah struk disetujui. Menulis hanya bila struk yang
 * disetujui masih sama (hash + total akhir cocok) dan belum lunas,
 * supaya unggahan struk baru tidak tertimpa kode lama.
 * Mengembalikan { issued, paymentStatus, payAmount, expiresAt } atau
 * { issued:false, reason }.
 */
async function issueFinalPaymentCode(db, FieldValue, orderId, expected) {
  const orderRef = db.collection('orders').doc(orderId);
  const snap = await orderRef.get();
  if (!snap.exists) return { issued: false, reason: 'NOT_FOUND' };
  const order = snap.data() || {};
  if (!isTalanganOrder(order) || !receiptApproved(order)) {
    return { issued: false, reason: 'RECEIPT_NOT_APPROVED' };
  }
  if (order.paymentStatus === 'paid_verified') {
    return { issued: false, reason: 'ALREADY_PAID' };
  }
  if (order.paymentStatus === 'awaiting_transfer_verification') {
    return { issued: false, reason: 'AWAITING_TRANSFER_VERIFICATION' };
  }
  const method = order.paymentMethod;
  if (method !== 'qris' && method !== 'transfer') {
    return { issued: false, reason: 'CASH' };
  }
  const finalTotal = finalTotalOf(order);
  if (!finalTotal || finalTotal <= 0) return { issued: false, reason: 'NO_FINAL_TOTAL' };
  if (expected && expected.receiptPhotoHash &&
      order.receiptPhotoHash !== expected.receiptPhotoHash) {
    return { issued: false, reason: 'RECEIPT_CHANGED' };
  }

  // Kode yang masih berlaku tidak diganti (frontend boleh memanggil
  // ulang dengan aman); yang kedaluwarsa diterbitkan baru.
  const existingPay = Number(method === 'qris' ? order.qrisPayAmount : order.transferPayAmount);
  const existingExp = toMillis(method === 'qris' ? order.qrisExpiresAt : order.transferExpiresAt);
  const awaiting = method === 'qris'
    ? order.paymentStatus === 'awaiting_qris_verification'
    : ['awaiting_transfer_proof', 'transfer_rejected'].includes(order.paymentStatus);
  if (!expected?.force && awaiting && existingPay > finalTotal &&
      existingPay < finalTotal + 1000 && existingExp && existingExp > Date.now()) {
    return {
      issued: false, reason: 'STILL_VALID', paymentStatus: order.paymentStatus,
      payAmount: existingPay, expiresAt: new Date(existingExp).toISOString(),
      finalTotalAmount: finalTotal
    };
  }

  const alloc = await allocateQrisCode(db, finalTotal);
  const paymentStatus = method === 'qris'
    ? 'awaiting_qris_verification' : 'awaiting_transfer_proof';
  const fields = method === 'qris' ? {
    qrisUniqueCode: alloc.qrisUniqueCode,
    qrisPayAmount: alloc.qrisPayAmount,
    qrisExpiresAt: alloc.qrisExpiresAt,
    qrisClaimAttempts: 0,
    qrisClaimLocked: false
  } : {
    transferUniqueCode: alloc.qrisUniqueCode,
    transferPayAmount: alloc.qrisPayAmount,
    transferExpiresAt: alloc.qrisExpiresAt,
    transferBank: 'SeaBank',
    transferProofHash: FieldValue.delete(),
    transferClaimedAmount: FieldValue.delete()
  };

  let written = false;
  await db.runTransaction(async (tx) => {
    const freshSnap = await tx.get(orderRef);
    if (!freshSnap.exists) return;
    const fresh = freshSnap.data() || {};
    if (!receiptApproved(fresh) || fresh.paymentStatus === 'paid_verified') return;
    if (expected && expected.receiptPhotoHash &&
        fresh.receiptPhotoHash !== expected.receiptPhotoHash) return;
    if (finalTotalOf(fresh) !== finalTotal) return;
    tx.update(orderRef, {
      ...fields,
      paymentStatus,
      totalAmount: finalTotal,
      finalGrandTotal: finalTotal,
      finalTotalAmount: finalTotal,
      paymentCodeIssuedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    written = true;
  });
  if (!written) return { issued: false, reason: 'RECEIPT_CHANGED' };
  return {
    issued: true, paymentStatus,
    payAmount: alloc.qrisPayAmount,
    uniqueCode: alloc.qrisUniqueCode,
    expiresAt: alloc.qrisExpiresAt instanceof Date
      ? alloc.qrisExpiresAt.toISOString() : alloc.qrisExpiresAt,
    finalTotalAmount: finalTotal
  };
}

module.exports = {
  MAX_RECEIPT_BYTES,
  MAX_RECEIPT_TOTAL,
  isTalanganOrder,
  priceCapOf,
  receiptApproved,
  approvedReceiptTotalOf,
  finalTotalOf,
  driverNetOngkirOf,
  walletCreditAmountOf,
  parseReceiptImage,
  toMillis,
  clearedPaymentCodeFields,
  issueFinalPaymentCode
};
