const crypto = require('crypto');
const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText } = require('../_lib/securityGuard');
const { logActivity } = require('../shared/activity-log');
const { isTalanganOrder, receiptApproved, walletCreditAmountOf } =
  require('../shared/jastip-talangan');
const { canonicalStatusOf, driverIdOf } = require('../shared/order-status');

/**
 * POST /api/customer/qris-claim { orderId, amount, proofDataUrl, idempotencyKey }
 * Bukti foto WAJIB (keputusan Yuti): tanpa bukti klaim ditolak server.
 * Bukti privat payment_proofs_private, hash anti pakai ulang antar order,
 * hanya super admin yang melihatnya di daftar lunas otomatis.
 *
 * QRIS kode unik OTOMATIS (keputusan Yuti 2026-12-23): nominal persis
 * cocok + belum kedaluwarsa + belum diklaim = langsung paid_verified
 * tanpa persetujuan admin. Admin mengecek daftar otomatis dan bisa
 * membatalkan lunas (revoke) bila mutasi tidak ada.
 *
 * Pengaman: order batal/ditolak tidak bisa dilunasi klaim; order selesai
 * yang belum lunas (mis. talangan bayar saat antar) hanya dilunasi
 * pembayarannya — status order tidak dihidupkan/diubah — dan kredit
 * dompet driver terjadi sekali saja dalam transaksi yang sama.
 * Replay klaim sesudah lunas aman (alreadyPaid, tanpa kredit dobel).
 * Maks 3x klaim salah (nominal/kedaluwarsa/bukti pakai ulang).
 */
const MAX_CLAIMS = 3;
const MAX_PROOF_BYTES = 320 * 1024;

function parseProof(dataUrl) {
  const m = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/
    .exec(String(dataUrl || ''));
  if (!m) return null;
  let buf;
  try { buf = Buffer.from(m[2], 'base64'); } catch (e) { return null; }
  if (!buf.length || buf.length > MAX_PROOF_BYTES) return null;
  const magicOk =
    (buf[0] === 0xff && buf[1] === 0xd8) ||
    (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ||
    (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP');
  if (!magicOk) return null;
  return { mime: 'image/' + (m[1] === 'jpg' ? 'jpeg' : m[1]), bytes: buf.length,
    hash: crypto.createHash('sha256').update(buf).digest('hex'), dataUrl: String(dataUrl) };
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

/** Catatan penanggung diskon: platform, kecuali order sudah mencatat lain. */
function discountBearerPatch(order) {
  const discount = Number((order || {}).discountAmount || 0);
  if (!(discount > 0) || (order || {}).discountBearer) return {};
  return { discountBearer: 'platform', platformDiscountAmount: discount };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  }
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  const role = (authCtx.user && authCtx.user.role) || 'customer';
  if (!['customer', 'super_admin'].includes(role)) {
    return sendError(res, 'Hanya pelanggan yang bisa mengklaim pembayaran.', 403, 'FORBIDDEN');
  }
  if (!checkRateLimit(req, res, {
    prefix: 'customer_qris_claim', maxRequests: 15, windowMs: 60000, uid: authCtx.uid
  })) return;

  try {
    const orderId = sanitizeText(req.body?.orderId, 80);
    const amount = Math.round(Number(req.body?.amount));
    const idemKey = sanitizeText(req.body?.idempotencyKey, 80);
    if (!orderId) return sendError(res, 'ID pesanan wajib disertakan.', 400, 'BAD_REQUEST');
    if (!Number.isFinite(amount) || amount <= 0) {
      return sendError(res, 'Isi nominal persis yang kamu bayar.', 400, 'BAD_REQUEST');
    }
    const proof = parseProof(req.body?.proofDataUrl);
    if (!proof) return sendError(res, 'Bukti pembayaran QRIS wajib berupa foto (maks 300KB). Unggah foto bukti dulu ya.', 400, 'PROOF_REQUIRED');

    const orderRef = db.collection('orders').doc(orderId);
    const proofRef = db.collection('payment_proofs_private').doc(proof.hash);
    let outcome;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(orderRef);
      if (!snap.exists) { const e = new Error('NOT_FOUND'); e.code = 'NOT_FOUND'; throw e; }
      const order = snap.data() || {};
      if (order.customerId !== authCtx.uid) { const e = new Error('FORBIDDEN'); e.code = 'FORBIDDEN'; throw e; }

      // Order batal/ditolak tidak bisa dilunasi, termasuk replay.
      if (canonicalStatusOf(order) === 'cancelled') {
        const e = new Error('ORDER_CLOSED'); e.code = 'ORDER_CLOSED'; throw e;
      }
      if (order.paymentStatus === 'paid_verified') {
        // Replay (kunci idempotensi sama atau kirim ulang biasa) aman:
        // tidak ada kredit dobel, bukti baru tidak disimpan.
        outcome = { alreadyPaid: true, orderCode: order.orderCode || '' };
        return;
      }
      if (order.paymentStatus !== 'awaiting_qris_verification') {
        const e = new Error('NOT_AWAITING'); e.code = 'NOT_AWAITING'; e.currentStatus = order.paymentStatus || ''; throw e;
      }
      // Talangan: kode hanya sah untuk total akhir struk disetujui.
      if (isTalanganOrder(order) && !receiptApproved(order)) {
        const e = new Error('NOT_AWAITING'); e.code = 'NOT_AWAITING'; throw e;
      }
      const attempts = Number(order.qrisClaimAttempts || 0);
      if (attempts >= MAX_CLAIMS) { const e = new Error('CLAIM_LIMIT'); e.code = 'CLAIM_LIMIT'; throw e; }
      const failAttempt = (error) => {
        tx.update(orderRef, {
          qrisClaimAttempts: attempts + 1,
          qrisClaimLocked: attempts + 1 >= MAX_CLAIMS,
          qrisAnomaly: attempts + 1 >= MAX_CLAIMS,
          updatedAt: FieldValue.serverTimestamp()
        });
        outcome = { error, remaining: MAX_CLAIMS - attempts - 1 };
      };

      const expiresMs = toMillis(order.qrisExpiresAt);
      if (!expiresMs || Date.now() > expiresMs) { failAttempt('EXPIRED'); return; }
      if (amount !== Number(order.qrisPayAmount || 0)) { failAttempt('AMOUNT_MISMATCH'); return; }

      const pSnap = await tx.get(proofRef);
      if (pSnap.exists) {
        const prev = pSnap.data() || {};
        // Bukti yang sama untuk order yang sama (mis. ditempel dulu via
        // payment-proof) sah; bukti order/orang lain = pakai ulang.
        if (prev.orderId !== orderId || prev.customerId !== authCtx.uid) {
          failAttempt('PROOF_REUSED');
          return;
        }
      } else {
        tx.set(proofRef, {
          orderId, customerId: authCtx.uid, hash: proof.hash, mime: proof.mime,
          bytes: proof.bytes, dataUrl: proof.dataUrl, kind: 'qris',
          createdAt: FieldValue.serverTimestamp()
        });
      }

      const upd = {
        paymentStatus: 'paid_verified',
        qrisProofHash: proof.hash,
        qrisPaidSource: 'otomatis',
        qrisClaimedAmount: amount,
        qrisClaimKey: idemKey || order.qrisClaimKey || '',
        qrisClaimRef: 'CLM-' + orderId.slice(-6).toUpperCase() + '-' + (attempts + 1),
        qrisClaimedAt: FieldValue.serverTimestamp(),
        qrisVerifiedAt: FieldValue.serverTimestamp(),
        paymentProofUrl: FieldValue.delete(),
        ...discountBearerPatch(order),
        updatedAt: FieldValue.serverTimestamp()
      };
      // Order sudah selesai: kredit dompet driver sekali saja, dalam
      // transaksi yang sama dengan pelunasan.
      const driverId = driverIdOf(order);
      if (canonicalStatusOf(order) === 'completed' && driverId && !order.walletCredited) {
        const net = isTalanganOrder(order) ? walletCreditAmountOf(order)
          : Number(order.driverNetEarning ?? Math.max(0, Number(order.totalAmount || 0) - Math.round(Number(order.totalAmount || 0) * 0.15)));
        if (net > 0) {
          const driverRef = db.collection('users').doc(String(driverId));
          const driverSnap = await tx.get(driverRef);
          if (driverSnap.exists) {
            tx.update(driverRef, { walletBalance: FieldValue.increment(net) });
            upd.walletCredited = true;
            upd.walletCreditedAmount = net;
            upd.walletCreditPending = false;
          } else {
            // Pembayaran tetap lunas; kredit ditandai menunggu supaya
            // pemilik bisa menyelesaikan manual, bukan gagal total.
            upd.walletCreditPending = true;
            upd.walletCreditPendingAmount = net;
          }
        }
      }
      tx.update(orderRef, upd);
      outcome = { alreadyPaid: false, orderCode: order.orderCode || '' };
    });

    if (outcome.error === 'PROOF_REUSED') return sendError(res, 'Foto bukti ini sudah pernah dipakai untuk pesanan lain. Unggah bukti pembayaran pesanan ini.', 400, 'PROOF_REUSED');
    if (outcome.error === 'EXPIRED') return sendError(res, 'Kode unik sudah kedaluwarsa. Hubungi pemilik lewat CS AI, jangan bayar lagi.', 400, 'QRIS_EXPIRED');
    if (outcome.error === 'AMOUNT_MISMATCH') return sendError(res, 'Pembayaran belum bisa dicocokkan. Periksa nominal persis di layar pesanan, atau hubungi pemilik lewat CS AI.', 400, 'AMOUNT_MISMATCH');
    if (!outcome.alreadyPaid) {
      await logActivity(authCtx, 'payment_qris_auto_paid',
        `Pembayaran QRIS order ${outcome.orderCode || orderId} lunas otomatis (nominal persis cocok).`,
        { targetType: 'order', targetId: orderId, metadata: { orderCode: outcome.orderCode, source: 'otomatis' } });
    }
    return sendSuccess(res, { paid: true, alreadyPaid: outcome.alreadyPaid, paymentStatus: 'paid_verified' },
      outcome.alreadyPaid ? 'Pembayaran ini sudah lunas.' : 'Bukti terkirim, pembayaran cocok, pesananmu lunas otomatis.');
  } catch (err) {
    if (err.code === 'NOT_FOUND') return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
    if (err.code === 'FORBIDDEN') return sendError(res, 'Akses ditolak. Bukan pesanan Anda.', 403, 'FORBIDDEN');
    if (err.code === 'ORDER_CLOSED') return sendError(res, 'Pesanan ini sudah batal/ditolak, pembayaran tidak bisa dilunasi. Hubungi pemilik lewat CS AI bila uang sudah terlanjur terkirim.', 409, 'ORDER_CLOSED');
    if (err.code === 'CLAIM_LIMIT') return sendError(res, 'Klaim sudah 3 kali. Hubungi pemilik lewat CS AI supaya dicek manual.', 429, 'CLAIM_LIMIT');
    if (err.code === 'NOT_AWAITING') return sendError(res, 'Pesanan ini tidak sedang menunggu pembayaran QRIS.', 400, 'NOT_AWAITING');
    console.error('[customer/qris-claim]', err && err.message);
    return sendError(res, 'Gagal memeriksa pembayaran. Coba lagi.', 500, 'QRIS_CLAIM_ERROR');
  }
};
module.exports.parseProof = parseProof;
module.exports.discountBearerPatch = discountBearerPatch;
module.exports.MAX_PROOF_BYTES = MAX_PROOF_BYTES;
module.exports.MAX_CLAIMS = MAX_CLAIMS;
