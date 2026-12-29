const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText } = require('../_lib/securityGuard');
const { logActivity, rupiah } = require('../shared/activity-log');
const { canonicalStatusOf, statusPatch } = require('../shared/order-status');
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


const ALLOWED_REASONS = [
  'Salah menentukan titik jemput atau tujuan',
  'Waktu tunggu driver terlalu lama',
  'Ingin mengubah detail pesanan atau metode bayar',
  'Perubahan rencana mendadak','Driver meminta saya membatalkan'
];

// Batal mandiri hanya sebelum driver antar/belanja/selesai. Daftar
// putih status kanonis: status tak dikenal tidak bisa dibatalkan dari
// sini (hubungi admin), bukan lolos karena tidak ada di daftar hitam.
const CANCELLABLE_STATUSES = ['waiting_resto', 'searching_driver', 'driver_assigned'];

/**
 * Nominal refund ke saldo konsumen untuk order yang sudah lunas
 * non-tunai. Yang dikembalikan nominal persis yang dibayar (termasuk
 * kode unik) bila tercatat; tanpa catatan klaim, total order.
 * Tunai/belum lunas/sudah refund = 0 (tidak ada uang sistem yang
 * perlu kembali; tunai belum diterima siapa pun sebelum antar).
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
  // Kode unik maks 999: klaim di atas total+999 tidak masuk akal,
  // jangan refund lebih dari yang mungkin dibayar.
  if (total > 0) amount = Math.min(amount, total + 999);
  return amount > 0 ? amount : 0;
}

function codedError(code) {
  const e = new Error(code);
  e.code = code;
  return e;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  const { uid } = authCtx;

  try {
    const body = req.body || {};
    const orderId = sanitizeText(body.orderId, 80);
    const reason = sanitizeText(body.reason, 160);

    if (!orderId) {
      return sendError(res, 'ID pesanan wajib disertakan.', 400, 'ORDER_ID_REQUIRED');
    }
    if (!reason || !ALLOWED_REASONS.includes(reason)) {
      return sendError(res, 'Pilih alasan pembatalan resmi terlebih dahulu.', 400, 'CANCEL_REASON_REQUIRED');
    }

    const orderRef = db.collection('orders').doc(orderId);
    const peek = await orderRef.get();
    if (!peek.exists) {
      return sendError(res, 'Pesanan tidak ditemukan.', 404, 'ORDER_NOT_FOUND');
    }
    const peekData = peek.data() || {};
    if (peekData.customerId !== uid) {
      return sendError(res, 'Anda tidak berhak membatalkan pesanan ini.', 403, 'FORBIDDEN_OWNER');
    }
    const peekStatus = canonicalStatusOf(peekData);

    // Cek frekuensi pembatalan 24 jam terakhir (maks 7x) hanya untuk
    // pembatalan baru; order yang sudah batal (mis. ditolak resto /
    // dibatalkan admin) tetap boleh memicu refund-nya di bawah.
    let cancelCount24h = 0;
    if (peekStatus !== 'cancelled') {
      const dayAgoMs = Date.now() - 24 * 60 * 60 * 1000;
      const recentSnap = await db
        .collection('orders')
        .where('customerId', '==', uid)
        .where('status', '==', 'cancelled')
        .limit(10)
        .get();
      recentSnap.forEach(d => {
        const data = d.data() || {};
        if (data.cancelledBy === 'customer') {
          const cMs = data.cancelledAt?._seconds ? data.cancelledAt._seconds * 1000 : 0;
          if (cMs >= dayAgoMs) cancelCount24h += 1;
        }
      });
      if (cancelCount24h >= 7) {
        return sendError(
          res,
          'Batas maksimal pembatalan mandiri (7x dalam 24 jam) telah tercapai. Hubungi Admin Operasional.',
          429,
          'CANCEL_RATE_LIMIT'
        );
      }
    }

    // Transaksi: batal + refund saldo konsumen atomik dan sekali saja.
    // Status dibaca ulang di transaksi supaya balapan dengan driver
    // (antar/selesai) atau pembatalan lain tidak dobel refund.
    let result;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(orderRef);
      if (!snap.exists) throw codedError('ORDER_NOT_FOUND');
      const ord = snap.data() || {};
      if (ord.customerId !== uid) throw codedError('FORBIDDEN_OWNER');
      const st = canonicalStatusOf(ord);

      const refundAmount = refundAmountOf(ord);
      let userRef = null;
      if (refundAmount > 0) {
        userRef = db.collection('users').doc(uid);
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) throw codedError('REFUND_TARGET_MISSING');
      }
      const promoPatch = await promoReleasePatch(tx, ord);
      const refundPatch = refundAmount > 0 ? {
        paymentStatus: 'refunded',
        refundAmount,
        refundCredited: true,
        refundedAt: FieldValue.serverTimestamp(),
        refundDestination: 'customer_wallet'
      } : {};

      if (st === 'cancelled') {
        // Sudah batal (konsumen/resto/admin): hanya refund yang belum
        // tercatat yang diproses, sekali. cancelledBy asal tidak diubah.
        if (refundAmount > 0 || promoPatch.promoReleasedAt) {
          tx.update(orderRef, {
            ...refundPatch,
            ...promoPatch,
            updatedAt: FieldValue.serverTimestamp()
          });
          tx.update(userRef, {
            walletBalance: FieldValue.increment(refundAmount),
            updatedAt: FieldValue.serverTimestamp()
          });
        }
        result = { alreadyCancelled: true, refundAmount, order: ord };
        return;
      }

      if (!CANCELLABLE_STATUSES.includes(st)) {
        // driver_arrived/shopping/picked_up/on_the_way/completed dan
        // status tak dikenal: terkunci.
        throw codedError('CANCEL_LOCKED_PROGRESS');
      }
      if (st === 'driver_assigned') {
        if (Array.isArray(ord.stops) && ord.stops.some(s => s.status === 'bought' || s.receiptVerified)) {
          throw codedError('JASTIP_ALREADY_BOUGHT');
        }
        const assignedAtMs = ord.assignedAt?._seconds
          ? ord.assignedAt._seconds * 1000
          : ord.acceptedAt?._seconds
          ? ord.acceptedAt._seconds * 1000
          : ord.updatedAt?._seconds
          ? ord.updatedAt._seconds * 1000
          : 0;
        if (assignedAtMs > 0 && Date.now() - assignedAtMs > 3 * 60 * 1000) {
          throw codedError('GRACE_PERIOD_EXPIRED');
        }
      }

      tx.update(orderRef, {
        ...statusPatch('cancelled', FieldValue, ord),
        cancelledBy: 'customer',
        cancelReason: reason,
        cancelledAt: FieldValue.serverTimestamp(),
        ...refundPatch,
        ...promoPatch,
        updatedAt: FieldValue.serverTimestamp()
      });
      if (refundAmount > 0) {
        tx.update(userRef, {
          walletBalance: FieldValue.increment(refundAmount),
          updatedAt: FieldValue.serverTimestamp()
        });
      }
      result = { alreadyCancelled: false, refundAmount, order: ord, previousStatus: st };
    });

    if (!result.alreadyCancelled) {
      await db.collection('audit_logs').add({
        action: 'CUSTOMER_ORDER_CANCELLED',
        actorUid: uid,
        orderId,
        previousStatus: result.previousStatus,
        reason,
        refundAmount: result.refundAmount,
        cancelCount24h: cancelCount24h + 1,
        createdAt: FieldValue.serverTimestamp()
      });
      await logActivity(authCtx, 'order_cancelled',
        `Membatalkan order ${result.order.orderCode || orderId}. Alasan: ${reason}` +
        (result.refundAmount > 0
          ? ` Refund ${rupiah(result.refundAmount)} masuk saldo konsumen.` : ''),
        { targetType: 'order', targetId: orderId,
          metadata: { orderCode: result.order.orderCode || '',
            serviceType: result.order.serviceType || '',
            refundAmount: result.refundAmount } });
    } else if (result.refundAmount > 0) {
      await logActivity(authCtx, 'order_refunded',
        `Refund ${rupiah(result.refundAmount)} order batal ${result.order.orderCode || orderId} masuk saldo konsumen.`,
        { targetType: 'order', targetId: orderId,
          metadata: { orderCode: result.order.orderCode || '',
            refundAmount: result.refundAmount } });
    }

    return sendSuccess(res, {
      orderId,
      status: 'cancelled',
      alreadyCancelled: result.alreadyCancelled,
      refundAmount: result.refundAmount,
      refundedToWallet: result.refundAmount > 0,
      remainingDailyCancels: Math.max(0, 6 - cancelCount24h)
    }, result.refundAmount > 0
      ? `Pesanan dibatalkan. Refund ${rupiah(result.refundAmount)} masuk ke saldo kamu.`
      : 'Pesanan dibatalkan.');
  } catch (err) {
    if (err && err.code === 'ORDER_NOT_FOUND') {
      return sendError(res, 'Pesanan tidak ditemukan.', 404, 'ORDER_NOT_FOUND');
    }
    if (err && err.code === 'FORBIDDEN_OWNER') {
      return sendError(res, 'Anda tidak berhak membatalkan pesanan ini.', 403, 'FORBIDDEN_OWNER');
    }
    if (err && err.code === 'CANCEL_LOCKED_PROGRESS') {
      return sendError(res,
        'Pesanan sudah diproses / driver sudah tiba. Pembatalan mandiri dikunci, silakan hubungi Admin Operasional.',
        403, 'CANCEL_LOCKED_PROGRESS');
    }
    if (err && err.code === 'JASTIP_ALREADY_BOUGHT') {
      return sendError(res,
        'Driver sudah membelanjakan barang titipan Anda. Pembatalan mandiri dikunci.',
        403, 'JASTIP_ALREADY_BOUGHT');
    }
    if (err && err.code === 'GRACE_PERIOD_EXPIRED') {
      return sendError(res,
        'Batas waktu toleransi pembatalan mandiri (3 menit setelah driver menerima) telah habis.',
        403, 'GRACE_PERIOD_EXPIRED');
    }
    if (err && err.code === 'REFUND_TARGET_MISSING') {
      return sendError(res,
        'Saldo tujuan refund tidak ditemukan. Hubungi Admin Operasional supaya refund diselesaikan manual.',
        409, 'REFUND_TARGET_MISSING');
    }
    return sendError(res, 'Gagal membatalkan pesanan. Coba lagi sebentar.', 500, 'ORDER_CANCEL_ERROR');
  }
};
module.exports.refundAmountOf = refundAmountOf;
module.exports.CANCELLABLE_STATUSES = CANCELLABLE_STATUSES;
