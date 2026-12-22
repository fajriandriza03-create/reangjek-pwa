const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { requireSuperAdmin, writeAdminLog, tsToIso, fail } = require('./_shared');
const { isTalanganOrder, priceCapOf, walletCreditAmountOf } =
  require('../shared/jastip-talangan');

/**
 * GET  /api/admin/qris-verify — order QRIS menunggu verifikasi manual.
 * POST /api/admin/qris-verify { orderId, action: 'mark_paid' | 'reject', reason }
 *
 * QRIS statis + kode unik (lihat shared/qris-code.js): pembeli membayar
 * qrisPayAmount = totalAmount + qrisUniqueCode. Super admin mencocokkan
 * nominal persis itu dengan mutasi rekening, lalu menandai lunas di sini.
 * Tidak ada status lunas otomatis.
 *
 * Hanya super_admin. Serializer GET sengaja ramping: nama pembeli saja,
 * tanpa nomor HP, alamat, atau bukti foto.
 *
 * Keduanya lewat transaksi dan hanya dari paymentStatus
 * 'awaiting_qris_verification', anti dobel proses.
 * Reject TIDAK membatalkan order otomatis: order tetap berjalan apa adanya,
 * pembeli bisa bayar ulang atau diatur sendiri oleh pemilik.
 */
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
      const qrisOrders = snap.docs.map((doc) => {
        const d = doc.data() || {};
        const qrisExpiresAt = tsToIso(d.qrisExpiresAt);
        return {
          orderId: doc.id,
          orderCode: d.orderCode || '',
          customerName: d.customerName || '',
          storeName: d.storeName || '',
          serviceType: d.serviceType || '',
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
        let proofDataUrl = '';
        if (d.qrisProofHash) {
          const ps = await db.collection('payment_proofs_private').doc(String(d.qrisProofHash)).get();
          if (ps.exists && (ps.data() || {}).orderId === doc.id) proofDataUrl = (ps.data() || {}).dataUrl || '';
        }
        autoPaid.push({
          orderId: doc.id, orderCode: d.orderCode || '',
          customerName: d.customerName || '', serviceType: d.serviceType || '',
          totalAmount: Number(d.totalAmount || d.finalGrandTotal || 0),
          qrisUniqueCode: Number(d.qrisUniqueCode || 0),
          qrisPayAmount: Number(d.qrisPayAmount || 0),
          qrisClaimedAt: tsToIso(d.qrisClaimedAt), anomaly: Boolean(d.qrisAnomaly), proofDataUrl
        });
      }
      const trSnap = await db.collection('orders')
        .where('paymentStatus', '==', 'awaiting_transfer_verification').limit(50).get();
      const transferOrders = [];
      for (const doc of trSnap.docs) {
        const d = doc.data() || {};
        let proofDataUrl = '';
        if (d.transferProofHash) {
          const ps = await db.collection('payment_proofs_private').doc(String(d.transferProofHash)).get();
          if (ps.exists) proofDataUrl = (ps.data() || {}).dataUrl || '';
        }
        transferOrders.push({
          orderId: doc.id, orderCode: d.orderCode || '', customerName: d.customerName || '',
          serviceType: d.serviceType || '', totalAmount: Number(d.totalAmount || d.finalGrandTotal || 0),
          transferUniqueCode: Number(d.transferUniqueCode || 0),
          transferPayAmount: Number(d.transferPayAmount || 0),
          transferClaimedAt: tsToIso(d.transferClaimedAt), proofDataUrl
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
          serviceType: d.serviceType || '', status: d.status || '',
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
        if (!snap.exists) {
          const err = new Error('NOT_FOUND');
          err.code = 'NOT_FOUND';
          throw err;
        }
        const order = snap.data() || {};
        if (action === 'revoke') {
          if (order.paymentStatus !== 'paid_verified') {
            const err = new Error('ALREADY_PROCESSED'); err.code = 'ALREADY_PROCESSED';
            err.currentStatus = order.paymentStatus || ''; throw err;
          }
          const upd = {
            paymentStatus: 'qris_revoked', qrisRevokeReason: reason,
            qrisRevokedAt: FieldValue.serverTimestamp(), qrisRevokedBy: authCtx.uid,
            qrisAnomaly: true, updatedAt: FieldValue.serverTimestamp()
          };
          if (order.walletCredited && order.driverId && Number(order.walletCreditedAmount || 0) > 0) {
            tx.update(db.collection('users').doc(order.driverId),
              { walletBalance: FieldValue.increment(-Number(order.walletCreditedAmount)) });
            upd.walletCredited = false; upd.walletReversed = true;
          }
          tx.update(orderRef, upd);
          result = { orderId, orderCode: order.orderCode || '', paymentStatus: 'qris_revoked',
            totalAmount: Number(order.totalAmount || order.finalGrandTotal || 0),
            qrisUniqueCode: Number(order.qrisUniqueCode || 0),
            qrisPayAmount: Number(order.qrisPayAmount || 0) };
          return;
        }
        if (action === 'transfer_approve' || action === 'transfer_reject') {
          if (order.paymentMethod !== 'transfer' || order.paymentStatus !== 'awaiting_transfer_verification') {
            const err = new Error('ALREADY_PROCESSED'); err.code = 'ALREADY_PROCESSED';
            err.currentStatus = order.paymentStatus || ''; throw err;
          }
          const upd = action === 'transfer_approve' ? {
            paymentStatus: 'paid_verified', transferPaidSource: 'admin',
            transferVerifiedAt: FieldValue.serverTimestamp(), transferVerifiedBy: authCtx.uid,
            updatedAt: FieldValue.serverTimestamp()
          } : {
            paymentStatus: 'transfer_rejected', transferRejectReason: reason,
            transferRejectedAt: FieldValue.serverTimestamp(), transferRejectedBy: authCtx.uid,
            updatedAt: FieldValue.serverTimestamp()
          };
          if (action === 'transfer_approve' && order.status === 'completed' && order.driverId && !order.walletCredited) {
            const net = isTalanganOrder(order) ? walletCreditAmountOf(order)
              : Number(order.driverNetEarning ?? Math.max(0, Number(order.totalAmount||0) - Math.round(Number(order.totalAmount||0)*0.15)));
            if (net > 0) {
              tx.update(db.collection('users').doc(order.driverId), { walletBalance: FieldValue.increment(net) });
              upd.walletCredited = true; upd.walletCreditedAmount = net;
            }
          }
          tx.update(orderRef, upd);
          result = { orderId, orderCode: order.orderCode || '',
            paymentStatus: upd.paymentStatus,
            totalAmount: Number(order.totalAmount || order.finalGrandTotal || 0),
            transferPayAmount: Number(order.transferPayAmount || 0) };
          return;
        }
        if (order.paymentStatus !== 'awaiting_qris_verification') {
          const err = new Error('ALREADY_PROCESSED');
          err.code = 'ALREADY_PROCESSED';
          err.currentStatus = order.paymentStatus || '';
          throw err;
        }

        if (action === 'mark_paid') {
          const upd = {
            paymentStatus: 'paid_verified',
            qrisVerifiedAt: FieldValue.serverTimestamp(),
            qrisVerifiedBy: authCtx.uid,
            updatedAt: FieldValue.serverTimestamp()
          };
          // Order sudah selesai sebelum QRIS diverifikasi: kredit dompet
          // driver sekarang (sekali saja, ditandai walletCredited).
          if (order.status === 'completed' && order.driverId && !order.walletCredited) {
            const net = isTalanganOrder(order) ? walletCreditAmountOf(order)
              : Number(order.driverNetEarning ?? Math.max(0, Number(order.totalAmount||0) - Math.round(Number(order.totalAmount||0)*0.15)));
            if (net > 0) {
              tx.update(db.collection('users').doc(order.driverId), { walletBalance: FieldValue.increment(net) });
              upd.walletCredited = true;
              upd.walletCreditedAmount = net;
            }
          }
          tx.update(orderRef, upd);
        } else {
          // Order TIDAK dibatalkan otomatis di sini. Pembeli bisa bayar
          // ulang atau kelanjutannya diatur sendiri oleh pemilik.
          tx.update(orderRef, {
            paymentStatus: 'qris_rejected',
            qrisRejectReason: reason,
            qrisRejectedAt: FieldValue.serverTimestamp(),
            qrisRejectedBy: authCtx.uid,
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

      // writeAdminLog juga mencerminkan ke log aktivitas per orang.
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
        action === 'transfer_approve' ? 'Transfer disetujui, pesanan lunas.' : action === 'transfer_reject' ? 'Transfer ditolak.' : action === 'mark_paid' ? 'Pembayaran QRIS ditandai lunas.' : action === 'revoke' ? 'Lunas QRIS dibatalkan.' : 'Pembayaran QRIS ditolak.'
      );
    }

    return methodNotAllowed(res, ['GET', 'POST']);
  } catch (err) {
    if (err && err.code === 'NOT_FOUND') return sendError(res, 'Order tidak ditemukan.', 404, 'NOT_FOUND');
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
