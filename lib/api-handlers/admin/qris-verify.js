const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { requireSuperAdmin, writeAdminLog, tsToIso, fail } = require('./_shared');
const { isTalanganOrder, priceCapOf, walletCreditAmountOf } =
  require('../shared/jastip-talangan');
const { canonicalStatusOf, driverIdOf } = require('../shared/order-status');
const { CODE_TTL_MS } = require('../shared/qris-code');

/**
 * GET  /api/admin/qris-verify — antrean QRIS/transfer/struk untuk pemilik.
 * POST /api/admin/qris-verify { orderId, action, reason }
 *   action: mark_paid | reject | revoke | transfer_approve | transfer_reject
 *
 * Hanya super_admin. Bukti foto hanya dari koleksi privat
 * payment_proofs_private (hash harus milik order itu); field lama
 * orders.paymentProofUrl tidak pernah dikembalikan.
 *
 * Order batal/ditolak tidak bisa dilunasi atau ditolak ulang di sini dan
 * tidak ditampilkan di antrean menunggu. Order selesai yang belum lunas
 * hanya dilunasi pembayarannya (status order tidak dihidupkan) dan
 * kredit dompet driver terjadi sekali saja dalam transaksi yang sama.
 * Revoke tetap boleh untuk koreksi uang (membatalkan lunas + menarik
 * kredit dompet), termasuk order selesai/batal yang terlanjur lunas.
 *
 * transfer_reject memberi jendela unggah ulang 5 menit sejak penolakan
 * dengan nominal persis yang sama (reservasi nominal terkarantina
 * 24 jam, jadi tidak tertukar order lain) dan mereset hitungan
 * percobaan; sesudah jendela itu transfer-claim menegakkan batas waktu.
 */

function codedError(code, currentStatus) {
  const e = new Error(code);
  e.code = code;
  if (currentStatus !== undefined) e.currentStatus = currentStatus;
  return e;
}

function discountBearerPatch(order) {
  const discount = Number((order || {}).discountAmount || 0);
  if (!(discount > 0) || (order || {}).discountBearer) return {};
  return { discountBearer: 'platform', platformDiscountAmount: discount };
}

/**
 * Kredit dompet driver sekali saja bila order sudah selesai.
 * Dipanggil di dalam transaksi; semua baca sebelum tulis pemanggil.
 * Mengembalikan patch order. Bila dokumen driver hilang, pembayaran
 * tetap lunas dan kredit ditandai menunggu penyelesaian manual.
 */
async function walletCreditPatch(tx, order) {
  const driverId = driverIdOf(order);
  if (canonicalStatusOf(order) !== 'completed' || !driverId || order.walletCredited) {
    return {};
  }
  const net = isTalanganOrder(order) ? walletCreditAmountOf(order)
    : Number(order.driverNetEarning ?? Math.max(0,
      Number(order.totalAmount || 0) - Math.round(Number(order.totalAmount || 0) * 0.15)));
  if (!(net > 0)) return {};
  const driverRef = db.collection('users').doc(String(driverId));
  const driverSnap = await tx.get(driverRef);
  if (!driverSnap.exists) {
    return { walletCreditPending: true, walletCreditPendingAmount: net };
  }
  tx.update(driverRef, { walletBalance: FieldValue.increment(net) });
  return { walletCredited: true, walletCreditedAmount: net, walletCreditPending: false };
}

async function privateProofDataUrl(orderId, hash) {
  if (!hash) return '';
  const ps = await db.collection('payment_proofs_private').doc(String(hash)).get();
  if (!ps.exists || (ps.data() || {}).orderId !== orderId) return '';
  return (ps.data() || {}).dataUrl || '';
}

module.exports = async function handler(req, res) {
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    if (req.method === 'GET') {
      const snap = await db.collection('orders')
        .where('paymentStatus', '==', 'awaiting_qris_verification')
        .limit(50)
        .get();

      const now = Date.now();
      const qrisOrders = snap.docs
        .filter((doc) => canonicalStatusOf(doc.data() || {}) !== 'cancelled')
        .map((doc) => {
          const d = doc.data() || {};
          const qrisExpiresAt = tsToIso(d.qrisExpiresAt);
          return {
            orderId: doc.id,
            orderCode: d.orderCode || '',
            customerName: d.customerName || '',
            storeName: d.storeName || '',
            serviceType: d.serviceType || '',
            status: canonicalStatusOf(d),
            totalAmount: Number(d.totalAmount || d.finalGrandTotal || 0),
            qrisUniqueCode: Number(d.qrisUniqueCode || 0),
            qrisPayAmount: Number(d.qrisPayAmount || 0),
            qrisExpiresAt,
            expired: Boolean(qrisExpiresAt && Date.parse(qrisExpiresAt) < now),
            createdAt: tsToIso(d.createdAt)
          };
        }).sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));

      const autoSnap = await db.collection('orders')
        .where('paymentStatus', '==', 'paid_verified')
        .where('qrisPaidSource', '==', 'otomatis')
        .limit(50).get();
      const autoPaid = [];
      for (const doc of autoSnap.docs) {
        const d = doc.data() || {};
        autoPaid.push({
          orderId: doc.id, orderCode: d.orderCode || '',
          customerName: d.customerName || '', serviceType: d.serviceType || '',
          status: canonicalStatusOf(d),
          totalAmount: Number(d.totalAmount || d.finalGrandTotal || 0),
          qrisUniqueCode: Number(d.qrisUniqueCode || 0),
          qrisPayAmount: Number(d.qrisPayAmount || 0),
          qrisClaimedAt: tsToIso(d.qrisClaimedAt), anomaly: Boolean(d.qrisAnomaly),
          proofDataUrl: await privateProofDataUrl(doc.id, d.qrisProofHash)
        });
      }
      const trSnap = await db.collection('orders')
        .where('paymentStatus', '==', 'awaiting_transfer_verification').limit(50).get();
      const transferOrders = [];
      for (const doc of trSnap.docs) {
        const d = doc.data() || {};
        if (canonicalStatusOf(d) === 'cancelled') continue;
        transferOrders.push({
          orderId: doc.id, orderCode: d.orderCode || '', customerName: d.customerName || '',
          serviceType: d.serviceType || '', status: canonicalStatusOf(d),
          totalAmount: Number(d.totalAmount || d.finalGrandTotal || 0),
          transferUniqueCode: Number(d.transferUniqueCode || 0),
          transferPayAmount: Number(d.transferPayAmount || 0),
          transferClaimedAt: tsToIso(d.transferClaimedAt),
          proofDataUrl: await privateProofDataUrl(doc.id, d.transferProofHash)
        });
      }
      // Anomali struk talangan (>150% batas): hanya super admin,
      // termasuk foto struk untuk dicek pemilik.
      const anomSnap = await db.collection('orders')
        .where('receiptAnomaly', '==', true).limit(50).get();
      const receiptAnomalies = [];
      for (const doc of anomSnap.docs) {
        const d = doc.data() || {};
        if (!isTalanganOrder(d)) continue;
        let receiptPhotoDataUrl = '';
        if (d.receiptPhotoHash) {
          const ps = await db.collection('receipt_photos_private')
            .doc(String(d.receiptPhotoHash)).get();
          if (ps.exists && (ps.data() || {}).orderId === doc.id) {
            receiptPhotoDataUrl = (ps.data() || {}).dataUrl || '';
          }
        }
        receiptAnomalies.push({
          orderId: doc.id, orderCode: d.orderCode || '',
          customerName: d.customerName || '', driverName: d.driverName || '',
          serviceType: d.serviceType || '', status: canonicalStatusOf(d),
          priceCap: priceCapOf(d), receiptTotal: Number(d.receiptTotal || 0),
          receiptStatus: d.receiptStatus || '',
          receiptAnomalyReason: d.receiptAnomalyReason || '',
          receiptPhotoDataUrl,
          receiptUploadedAt: tsToIso(d.receiptUploadedAt)
        });
      }
      return sendSuccess(res, { qrisOrders, autoPaid, transferOrders, receiptAnomalies });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      const orderId = sanitizeText(body.orderId || '', 80);
      const action = sanitizeText(body.action || '', 40);
      const reason = sanitizeText(body.reason || '', 300);
      if (!orderId) return sendError(res, 'ID order wajib diisi.', 400, 'BAD_REQUEST');
      if (!['mark_paid', 'reject', 'revoke', 'transfer_approve', 'transfer_reject'].includes(action)) {
        return sendError(res, 'Aksi tidak dikenali.', 400, 'UNKNOWN_ACTION');
      }
      if ((action === 'reject' || action === 'revoke' || action === 'transfer_reject') && !reason) {
        return sendError(res, 'Alasan penolakan wajib diisi.', 400, 'REASON_REQUIRED');
      }

      const orderRef = db.collection('orders').doc(orderId);
      let result;
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(orderRef);
        if (!snap.exists) throw codedError('NOT_FOUND');
        const order = snap.data() || {};
        const status = canonicalStatusOf(order);

        if (action === 'revoke') {
          if (order.paymentStatus !== 'paid_verified') {
            throw codedError('ALREADY_PROCESSED', order.paymentStatus || '');
          }
          const upd = {
            paymentStatus: 'qris_revoked', qrisRevokeReason: reason,
            qrisRevokedAt: FieldValue.serverTimestamp(), qrisRevokedBy: authCtx.uid,
            qrisAnomaly: true, paymentProofUrl: FieldValue.delete(),
            updatedAt: FieldValue.serverTimestamp()
          };
          const driverId = driverIdOf(order);
          if (order.walletCredited && driverId && Number(order.walletCreditedAmount || 0) > 0) {
            const driverRef = db.collection('users').doc(String(driverId));
            const driverSnap = await tx.get(driverRef);
            if (!driverSnap.exists) throw codedError('REFUND_TARGET_MISSING');
            tx.update(driverRef,
              { walletBalance: FieldValue.increment(-Number(order.walletCreditedAmount)) });
            upd.walletCredited = false;
            upd.walletReversed = true;
          }
          tx.update(orderRef, upd);
          result = { orderId, orderCode: order.orderCode || '', paymentStatus: 'qris_revoked',
            totalAmount: Number(order.totalAmount || order.finalGrandTotal || 0),
            qrisUniqueCode: Number(order.qrisUniqueCode || 0),
            qrisPayAmount: Number(order.qrisPayAmount || 0) };
          return;
        }

        // Selain revoke (koreksi uang), order batal/ditolak tidak boleh
        // dilunasi atau ditolak ulang — verifikasi tidak menghidupkan order.
        if (status === 'cancelled') throw codedError('ORDER_CLOSED');

        if (action === 'transfer_approve' || action === 'transfer_reject') {
          if (order.paymentMethod !== 'transfer' || order.paymentStatus !== 'awaiting_transfer_verification') {
            throw codedError('ALREADY_PROCESSED', order.paymentStatus || '');
          }
          let upd;
          if (action === 'transfer_approve') {
            upd = {
              paymentStatus: 'paid_verified', transferPaidSource: 'admin',
              transferVerifiedAt: FieldValue.serverTimestamp(), transferVerifiedBy: authCtx.uid,
              paymentProofUrl: FieldValue.delete(),
              ...discountBearerPatch(order),
              ...(await walletCreditPatch(tx, order)),
              updatedAt: FieldValue.serverTimestamp()
            };
          } else {
            upd = {
              paymentStatus: 'transfer_rejected', transferRejectReason: reason,
              transferRejectedAt: FieldValue.serverTimestamp(), transferRejectedBy: authCtx.uid,
              // Jendela unggah ulang bukti 5 menit sejak penolakan,
              // nominal persis sama; sesudah itu batas waktu ditegakkan.
              transferExpiresAt: new Date(Date.now() + CODE_TTL_MS),
              transferClaimAttempts: 0,
              transferClaimLocked: false,
              paymentProofUrl: FieldValue.delete(),
              updatedAt: FieldValue.serverTimestamp()
            };
          }
          tx.update(orderRef, upd);
          result = { orderId, orderCode: order.orderCode || '',
            paymentStatus: upd.paymentStatus,
            totalAmount: Number(order.totalAmount || order.finalGrandTotal || 0),
            transferPayAmount: Number(order.transferPayAmount || 0) };
          return;
        }

        if (order.paymentStatus !== 'awaiting_qris_verification') {
          throw codedError('ALREADY_PROCESSED', order.paymentStatus || '');
        }

        if (action === 'mark_paid') {
          const upd = {
            paymentStatus: 'paid_verified',
            qrisVerifiedAt: FieldValue.serverTimestamp(),
            qrisVerifiedBy: authCtx.uid,
            paymentProofUrl: FieldValue.delete(),
            ...discountBearerPatch(order),
            ...(await walletCreditPatch(tx, order)),
            updatedAt: FieldValue.serverTimestamp()
          };
          tx.update(orderRef, upd);
        } else {
          // Order TIDAK dibatalkan otomatis di sini.
          tx.update(orderRef, {
            paymentStatus: 'qris_rejected',
            qrisRejectReason: reason,
            qrisRejectedAt: FieldValue.serverTimestamp(),
            qrisRejectedBy: authCtx.uid,
            paymentProofUrl: FieldValue.delete(),
            updatedAt: FieldValue.serverTimestamp()
          });
        }

        result = {
          orderId,
          orderCode: order.orderCode || '',
          paymentStatus: action === 'mark_paid' ? 'paid_verified' : 'qris_rejected',
          totalAmount: Number(order.totalAmount || order.finalGrandTotal || 0),
          qrisUniqueCode: Number(order.qrisUniqueCode || 0),
          qrisPayAmount: Number(order.qrisPayAmount || 0)
        };
      });

      await writeAdminLog(
        authCtx,
        action === 'mark_paid' ? 'payment_qris_mark_paid' : action === 'revoke' ? 'payment_qris_revoke' : action === 'transfer_approve' ? 'payment_transfer_approve' : action === 'transfer_reject' ? 'payment_transfer_reject' : 'payment_qris_reject',
        'order',
        orderId,
        action === 'transfer_approve'
          ? `Setujui transfer SeaBank order ${result.orderCode || orderId} (bukti + mutasi cocok)`
          : action === 'transfer_reject'
            ? `Tolak transfer SeaBank order ${result.orderCode || orderId}: ${reason}`
            : action === 'mark_paid'
          ? `Tandai lunas QRIS order ${result.orderCode || orderId} (nominal persis cocok mutasi)`
          : action === 'revoke'
            ? `Batalkan lunas QRIS order ${result.orderCode || orderId}: ${reason}`
            : `Tolak pembayaran QRIS order ${result.orderCode || orderId}: ${reason}`
      );
      return sendSuccess(
        res,
        result,
        action === 'transfer_approve' ? 'Transfer disetujui, pesanan lunas.' : action === 'transfer_reject' ? 'Transfer ditolak. Pembeli punya 5 menit untuk unggah bukti ulang.' : action === 'mark_paid' ? 'Pembayaran QRIS ditandai lunas.' : action === 'revoke' ? 'Lunas QRIS dibatalkan.' : 'Pembayaran QRIS ditolak.'
      );
    }

    return methodNotAllowed(res, ['GET', 'POST']);
  } catch (err) {
    if (err && err.code === 'NOT_FOUND') return sendError(res, 'Order tidak ditemukan.', 404, 'NOT_FOUND');
    if (err && err.code === 'ORDER_CLOSED') return sendError(res, 'Order ini sudah batal/ditolak, verifikasi pembayaran tidak bisa menghidupkannya.', 409, 'ORDER_CLOSED');
    if (err && err.code === 'REFUND_TARGET_MISSING') return sendError(res, 'Dompet driver order ini tidak ditemukan, lunas belum dibatalkan supaya uang tidak hilang. Cek manual dulu.', 409, 'REFUND_TARGET_MISSING');
    if (err && err.code === 'ALREADY_PROCESSED') {
      const label = err.currentStatus === 'paid_verified'
        ? 'sudah ditandai lunas'
        : err.currentStatus === 'qris_rejected'
          ? 'sudah ditolak'
          : `status pembayarannya sudah berubah (${err.currentStatus || 'tidak diketahui'})`;
      return sendError(res, `Order ini sudah diproses sebelumnya: ${label}. Muat ulang daftarnya.`, 400, 'ALREADY_PROCESSED');
    }
    return fail(res, err, '[ADMIN_QRIS_VERIFY_ERROR]');
  }
};
module.exports.discountBearerPatch = discountBearerPatch;
