const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { requireSuperAdmin, writeAdminLog, tsToIso, fail } = require('./_shared');
const { canonicalStatusOf } = require('../shared/order-status');
const { releasePromoInTransaction } = require('../shared/promos');

/**
 * GET  /api/admin/finance — antrean pencairan PENDING (driver_cashouts
 *      + withdrawals resto/lapak) + antrean refund order batal yang
 *      sudah lunas + bukti pembayaran lama menunggu verifikasi.
 *      Hanya super_admin. Rekening tujuan selalu TERSAMAR di respons
 *      (••••1234); nomor penuh hanya di dokumen pencairan.
 * POST /api/admin/finance { withdrawalId, action: 'approve_cashout' |
 *      'reject_cashout', source?: 'driver_cashouts' }
 * POST /api/admin/finance { orderId, action: 'process_refund' }
 *
 * Saldo SUDAH dipotong sekali saat pengajuan dibuat, jadi:
 * - approve: hanya tandai APPROVED (transfer manual di luar sistem);
 * - reject: kembalikan ke saldo ASAL yang benar dalam transaksi yang
 *   sama — resto/lapak ke resto_profiles.balance, driver (jalur baru
 *   driver_cashouts maupun withdrawals lama) ke dompet driver
 *   users.walletBalance. Penolakan resto/lapak TIDAK PERNAH masuk
 *   dompet driver, termasuk bila restoId kosong (pakai uid pemilik).
 * - Bila saldo asal tidak ditemukan, pengajuan TIDAK ditandai ditolak:
 *   tetap PENDING supaya uang tidak hilang, pemilik menyelesaikan manual.
 *
 * Refund: order batal (konsumen/resto/lapak/admin) yang sudah lunas
 * QRIS/transfer dan belum refund masuk antrean; process_refund
 * mengkredit saldo konsumen sekali saja dalam transaksi (dijaga
 * refundCredited), menarik kembali kredit driver bila terlanjur ada.
 * Batal konsumen yang lunas sudah refund otomatis di order-cancel;
 * antrean ini menutup jalur batal resto/admin.
 *
 * Bukti bayar: field lama orders.paymentProofUrl tidak pernah lagi
 * dikembalikan. Foto bukti hanya diambil dari koleksi privat
 * payment_proofs_private lewat hash, dan hanya untuk super admin.
 * Order batal/ditolak/selesai tidak ditampilkan di antrean bukti.
 */

/** Murni: tujuan pengembalian saldo untuk satu pengajuan withdrawals. */
function refundTargetOf(wd) {
  const d = wd || {};
  const role = String(d.role || 'driver');
  if (role === 'resto' || role === 'lapak_umkm') {
    const id = d.restoId || d.uid;
    return id ? { collection: 'resto_profiles', id: String(id), field: 'balance' } : null;
  }
  if (role === 'driver' || role === '') {
    return d.uid
      ? { collection: 'users', id: String(d.uid), field: 'walletBalance' }
      : null;
  }
  return null;
}

/** Rekening tersamar: ••••1234. Nomor penuh tidak keluar endpoint ini. */
function maskAccount(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  return d ? '••••' + d.slice(-4) : '';
}

/**
 * Murni: nominal refund order batal yang sudah lunas non-tunai
 * (nominal persis terbayar termasuk kode unik bila tercatat).
 * Sama dengan customer/order-cancel refundAmountOf.
 */
function refundAmountOf(order) {
  const o = order || {};
  if (o.refundCredited || o.refundedAt) return 0;
  if (o.paymentStatus !== 'paid_verified') return 0;
  if (!['qris', 'transfer'].includes(String(o.paymentMethod || '').toLowerCase())) {
    return 0;
  }
  const total = Math.round(Number(o.totalAmount || o.finalGrandTotal || 0));
  const claimed = Math.round(Number(
    o.qrisClaimedAmount || o.transferClaimedAmount || 0));
  let amount = claimed > 0 ? claimed : total;
  if (total > 0) amount = Math.min(amount, total + 999);
  return amount > 0 ? amount : 0;
}

function codedError(code) {
  const e = new Error(code);
  e.code = code;
  return e;
}

module.exports = async function handler(req, res) {
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    if (req.method === 'GET') {
      const [wdSnap, proofSnap, dcSnap, paidSnap, cancelledSnap] = await Promise.all([
        db.collection('withdrawals').where('status', '==', 'PENDING').limit(30).get(),
        db.collection('orders').where('paymentStatus', '==', 'proof_uploaded').limit(10).get(),
        db.collection('driver_cashouts').where('status', '==', 'pending').limit(30).get(),
        db.collection('orders').where('paymentStatus', '==', 'paid_verified').limit(50).get(),
        db.collection('orders').where('status', '==', 'cancelled').limit(50).get()
      ]);

      const withdrawals = wdSnap.docs.map((doc) => {
        const d = doc.data() || {};
        const bank = d.bankInfo || {};
        return {
          id: doc.id,
          uid: d.uid || '',
          restoId: d.restoId || '',
          role: d.role || 'driver',
          amount: Number(d.amount || 0),
          bankName: bank.bankName || '',
          accountMasked: maskAccount(bank.accountNumber),
          accountHolder: bank.accountHolder || '',
          status: d.status || '',
          createdAt: tsToIso(d.createdAt)
        };
      });
      dcSnap.docs.forEach((doc) => {
        const d = doc.data() || {};
        withdrawals.push({
          id: doc.id, source: 'driver_cashouts',
          uid: d.driverId || '', role: 'driver',
          amount: Number(d.amount || 0),
          bankName: d.bankName || '',
          accountMasked: maskAccount(d.bankAccountNumber),
          accountHolder: d.bankAccountName || d.driverName || '',
          status: 'PENDING', createdAt: tsToIso(d.createdAt)
        });
      });
      withdrawals.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));

      const paymentProofs = [];
      for (const doc of proofSnap.docs) {
        const d = doc.data() || {};
        const status = canonicalStatusOf(d);
        if (status === 'cancelled' || status === 'completed') continue;
        let proofDataUrl = null;
        const hash = d.paymentProofHash || d.qrisProofHash || d.transferProofHash;
        if (hash) {
          const ps = await db.collection('payment_proofs_private').doc(String(hash)).get();
          if (ps.exists && (ps.data() || {}).orderId === doc.id) {
            proofDataUrl = (ps.data() || {}).dataUrl || null;
          }
        }
        paymentProofs.push({
          orderId: doc.id,
          orderCode: d.orderCode || '',
          customerName: d.customerName || '',
          status,
          totalAmount: Number(d.totalAmount || d.finalGrandTotal || 0),
          paymentMethod: d.paymentMethod || '',
          // Foto hanya dari koleksi privat; paymentProofUrl lama dibuang.
          proofDataUrl,
          hasLegacyProof: Boolean(d.paymentProofUrl) && !proofDataUrl,
          createdAt: tsToIso(d.createdAt)
        });
      }
      paymentProofs.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));

      // Antrean refund: order batal kanonis (termasuk ditolak resto/
      // lapak dan dibatalkan admin) yang sudah lunas dan belum refund.
      const refundQueue = [];
      const refundSeen = new Set();
      for (const doc of [...paidSnap.docs, ...cancelledSnap.docs]) {
        if (refundSeen.has(doc.id)) continue;
        refundSeen.add(doc.id);
        const d = doc.data() || {};
        if (canonicalStatusOf(d) !== 'cancelled') continue;
        const amount = refundAmountOf(d);
        if (!(amount > 0)) continue;
        refundQueue.push({
          orderId: doc.id,
          orderCode: d.orderCode || '',
          customerId: d.customerId || '',
          customerName: d.customerName || '',
          cancelledBy: d.cancelledBy || '',
          cancelReason: d.cancelReason || '',
          paymentMethod: d.paymentMethod || '',
          refundAmount: amount,
          cancelledAt: tsToIso(d.cancelledAt),
          createdAt: tsToIso(d.createdAt)
        });
      }
      refundQueue.sort((a, b) =>
        String(a.cancelledAt || a.createdAt || '')
          .localeCompare(String(b.cancelledAt || b.createdAt || '')));

      return sendSuccess(res, { withdrawals, paymentProofs, refundQueue });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      const withdrawalId = sanitizeText(body.withdrawalId || '', 80);
      const action = sanitizeText(body.action || '', 40);

      if (action === 'process_refund') {
        const orderId = sanitizeText(body.orderId || '', 80);
        if (!orderId) return sendError(res, 'ID order wajib diisi.', 400, 'BAD_REQUEST');
        const orderRef = db.collection('orders').doc(orderId);
        let refundResult;
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(orderRef);
          if (!snap.exists) throw codedError('NOT_FOUND');
          const order = snap.data() || {};
          if (canonicalStatusOf(order) !== 'cancelled') {
            throw codedError('NOT_CANCELLED');
          }
          const amount = refundAmountOf(order);
          if (!(amount > 0)) throw codedError('NOT_REFUNDABLE');
          if (!order.customerId) throw codedError('REFUND_TARGET_MISSING');
          const customerRef = db.collection('users').doc(String(order.customerId));
          const customerSnap = await tx.get(customerRef);
          if (!customerSnap.exists) throw codedError('REFUND_TARGET_MISSING');
          // Kredit driver yang terlanjur ada pada order batal ditarik
          // kembali di transaksi yang sama supaya tidak dobel bayar.
          const driverId = order.driverId || order.driverUid || '';
          const driverCredit = order.walletCredited
            ? Math.round(Number(order.walletCreditedAmount || 0)) : 0;
          let driverRef = null;
          if (driverId && driverCredit > 0) {
            driverRef = db.collection('users').doc(String(driverId));
            const driverSnap = await tx.get(driverRef);
            if (!driverSnap.exists) throw codedError('REFUND_TARGET_MISSING');
          }
          let promoPatch = {};
          if (order.promoId && order.promoCollection && !order.promoReleasedAt) {
            await releasePromoInTransaction(tx, db, FieldValue, {
              promoCollection: order.promoCollection, promoId: order.promoId,
              discountAmount: order.discountAmount,
              discountBearer: order.discountBearer
            });
            promoPatch = { promoReleasedAt: FieldValue.serverTimestamp() };
          }
          tx.update(orderRef, {
            ...promoPatch,
            paymentStatus: 'refunded',
            refundAmount: amount,
            refundCredited: true,
            refundedAt: FieldValue.serverTimestamp(),
            refundedBy: authCtx.uid,
            refundDestination: 'customer_wallet',
            ...(driverRef ? { walletCredited: false, walletReversed: true } : {}),
            updatedAt: FieldValue.serverTimestamp()
          });
          tx.update(customerRef, {
            walletBalance: FieldValue.increment(amount),
            updatedAt: FieldValue.serverTimestamp()
          });
          if (driverRef) {
            tx.update(driverRef, {
              walletBalance: FieldValue.increment(-driverCredit),
              updatedAt: FieldValue.serverTimestamp()
            });
          }
          refundResult = { orderId, orderCode: order.orderCode || '',
            customerId: order.customerId, refundAmount: amount,
            status: 'REFUNDED' };
        });
        await writeAdminLog(authCtx, 'process_refund', 'order', orderId,
          `Refund order batal ${refundResult.orderCode || orderId} Rp ${refundResult.refundAmount.toLocaleString('id-ID')} ke saldo konsumen ${refundResult.customerId}`);
        return sendSuccess(res, refundResult, 'Refund masuk saldo konsumen.');
      }

      if (!withdrawalId) return sendError(res, 'ID cashout wajib diisi.', 400, 'BAD_REQUEST');
      if (!['approve_cashout', 'reject_cashout'].includes(action)) {
        return sendError(res, 'Aksi tidak dikenali.', 400, 'UNKNOWN_ACTION');
      }

      // Sumber boleh tidak dikirim klien lama: deteksi dari koleksi mana
      // dokumen itu benar-benar ada. Status tetap dicek di transaksi.
      let source = body.source === 'driver_cashouts' ? 'driver_cashouts' : 'withdrawals';
      if (body.source !== 'driver_cashouts') {
        const wdPeek = await db.collection('withdrawals').doc(withdrawalId).get();
        if (!wdPeek.exists) {
          const dcPeek = await db.collection('driver_cashouts').doc(withdrawalId).get();
          if (dcPeek.exists) source = 'driver_cashouts';
        }
      }

      if (source === 'driver_cashouts') {
        const dcRef = db.collection('driver_cashouts').doc(withdrawalId);
        let dcResult;
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(dcRef);
          if (!snap.exists) throw codedError('NOT_FOUND');
          const dc = snap.data() || {};
          if (dc.status !== 'pending') throw codedError('NOT_PENDING');
          const amount = Math.round(Number(dc.amount || 0));
          if (!Number.isFinite(amount) || amount <= 0) throw codedError('INVALID_AMOUNT');
          let driverRef = null;
          if (action === 'reject_cashout') {
            if (!dc.driverId) throw codedError('REFUND_TARGET_MISSING');
            driverRef = db.collection('users').doc(String(dc.driverId));
            const driverSnap = await tx.get(driverRef);
            if (!driverSnap.exists) throw codedError('REFUND_TARGET_MISSING');
          }
          tx.update(dcRef, {
            status: action === 'approve_cashout' ? 'approved' : 'rejected',
            processedBy: authCtx.uid, processedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          });
          if (driverRef) {
            tx.update(driverRef, {
              walletBalance: FieldValue.increment(amount),
              updatedAt: FieldValue.serverTimestamp()
            });
          }
          dcResult = { withdrawalId, amount, uid: dc.driverId || '', status: action === 'approve_cashout' ? 'APPROVED' : 'REJECTED' };
        });
        await writeAdminLog(authCtx, action, 'driver_cashout', withdrawalId,
          `${action === 'approve_cashout' ? 'Setujui' : 'Tolak + kembalikan saldo'} pencairan driver Rp ${dcResult.amount.toLocaleString('id-ID')} (driver ${dcResult.uid})`);
        return sendSuccess(res, dcResult, 'Pencairan driver berhasil diproses.');
      }

      const wdRef = db.collection('withdrawals').doc(withdrawalId);
      let result;
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(wdRef);
        if (!snap.exists) throw codedError('NOT_FOUND');
        const wd = snap.data() || {};
        if (wd.status !== 'PENDING') throw codedError('NOT_PENDING');
        const amount = Math.round(Number(wd.amount || 0));
        if (!Number.isFinite(amount) || amount <= 0) throw codedError('INVALID_AMOUNT');

        let refundRef = null;
        let refundField = '';
        if (action === 'reject_cashout') {
          const target = refundTargetOf(wd);
          if (!target) throw codedError('REFUND_TARGET_MISSING');
          refundRef = db.collection(target.collection).doc(target.id);
          refundField = target.field;
          // Saldo asal wajib benar-benar ada (profil resto/lapak atau
          // dompet driver); kalau tidak, pengajuan tetap PENDING.
          const targetSnap = await tx.get(refundRef);
          if (!targetSnap.exists) throw codedError('REFUND_TARGET_MISSING');
        }

        tx.update(wdRef, {
          status: action === 'approve_cashout' ? 'APPROVED' : 'REJECTED',
          processedBy: authCtx.uid,
          processedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });
        if (refundRef) {
          tx.update(refundRef, {
            [refundField]: FieldValue.increment(amount),
            updatedAt: FieldValue.serverTimestamp()
          });
        }
        result = {
          withdrawalId, amount, uid: wd.uid || '', role: wd.role || 'driver',
          status: action === 'approve_cashout' ? 'APPROVED' : 'REJECTED'
        };
      });

      await writeAdminLog(
        authCtx,
        action,
        'withdrawal',
        withdrawalId,
        `${action === 'approve_cashout' ? 'Setujui' : 'Tolak + kembalikan saldo'} cashout Rp ${result.amount.toLocaleString('id-ID')} (${result.role} ${result.uid})`
      );
      return sendSuccess(res, result, 'Cashout berhasil diproses.');
    }

    return methodNotAllowed(res, ['GET', 'POST']);
  } catch (err) {
    if (err && err.code === 'NOT_FOUND') return sendError(res, 'Pengajuan cashout tidak ditemukan.', 404, 'NOT_FOUND');
    if (err && err.code === 'NOT_PENDING') return sendError(res, 'Cashout ini sudah diproses sebelumnya.', 400, 'NOT_PENDING');
    if (err && err.code === 'INVALID_AMOUNT') return sendError(res, 'Nominal cashout tidak valid, pengajuan dibiarkan menunggu untuk dicek manual.', 400, 'INVALID_AMOUNT');
    if (err && err.code === 'REFUND_TARGET_MISSING') return sendError(res, 'Saldo asal pengajuan ini tidak ditemukan, jadi belum ditolak supaya uang tidak hilang. Cek manual dulu.', 409, 'REFUND_TARGET_MISSING');
    if (err && err.code === 'NOT_CANCELLED') return sendError(res, 'Order ini tidak batal, refund tidak berlaku.', 400, 'NOT_CANCELLED');
    if (err && err.code === 'NOT_REFUNDABLE') return sendError(res, 'Order ini belum lunas atau refund sudah pernah masuk saldo konsumen.', 400, 'NOT_REFUNDABLE');
    return fail(res, err, '[ADMIN_FINANCE_ERROR]');
  }
};
module.exports.refundTargetOf = refundTargetOf;
module.exports.refundAmountOf = refundAmountOf;
module.exports.maskAccount = maskAccount;
