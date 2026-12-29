/**
 * Kode unik pembayaran QRIS statis + transfer SeaBank (Yuti 2026-12-23):
 * - kode dari crypto.randomInt (CSPRNG), tidak berurutan, tidak bisa
 *   ditebak dari order lain;
 * - SATU ruang kode untuk QRIS dan transfer: nominal persis dicadangkan
 *   ATOMIK di qris_reservations/{payAmount} lewat transaksi, jadi order
 *   QRIS dan order transfer tidak bisa memegang nominal bayar yang sama;
 * - selain reservasi, nominal dicek terhadap order aktif jalur QRIS
 *   (qrisPayAmount) DAN jalur transfer (transferPayAmount) supaya order
 *   lama yang terbit sebelum reservasi rapi tetap tidak tertabrak;
 * - bila nominal tabrakan, coba kode lain. Bila semua percobaan tabrakan,
 *   allocator MENOLAK (throw QRIS_CODE_UNAVAILABLE) — tidak pernah lagi
 *   menerbitkan kode yang diketahui berisiko tabrakan;
 * - masa berlaku 5 menit + karantina 24 jam sebelum nominal yang sama
 *   boleh dipakai ulang, supaya mutasi lama tidak tertukar order baru;
 * - kode terikat snapshot order (total+kode=nominal); mengubah total
 *   setelah kode terbit harus menerbitkan kode baru.
 */
const crypto = require('crypto');

const CODE_TTL_MS = 5 * 60 * 1000;
const QUARANTINE_MS = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 30;

// Status pembayaran yang masih memegang nominal bayar persisnya.
const ACTIVE_PAYMENT_STATUSES = [
  'awaiting_qris_verification',
  'awaiting_transfer_proof',
  'awaiting_transfer_verification',
  'transfer_rejected',
  'proof_uploaded'
];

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

/** Murni: apakah daftar dokumen order memegang nominal ini secara aktif? */
function payAmountClashes(orderDocs, payAmount) {
  return (orderDocs || []).some((d) => {
    const o = (d && typeof d.data === 'function' ? d.data() : d) || {};
    const held = Number(o.qrisPayAmount || 0) === payAmount ||
      Number(o.transferPayAmount || 0) === payAmount;
    return held && ACTIVE_PAYMENT_STATUSES.includes(o.paymentStatus);
  });
}

/**
 * Terbitkan kode unik untuk totalAmount.
 * opts: { kind: 'qris'|'transfer', orderId, randomInt } — opsional,
 * pemanggil lama (db, total) tetap jalan.
 * Throw err.code='QRIS_CODE_UNAVAILABLE' bila tidak ada nominal bebas;
 * pemanggil TIDAK boleh membuat order berkode tabrakan sebagai gantinya.
 */
async function allocateQrisCode(db, totalAmount, opts = {}) {
  const total = Math.round(Number(totalAmount) || 0);
  if (!Number.isFinite(total) || total <= 0) {
    const e = new Error('Total pembayaran tidak valid untuk kode unik.');
    e.code = 'INVALID_TOTAL';
    throw e;
  }
  const randomInt = typeof opts.randomInt === 'function'
    ? opts.randomInt : crypto.randomInt;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const code = randomInt(1, 1000);
    if (!Number.isInteger(code) || code < 1 || code > 999) continue;
    const payAmount = total + code;
    const now = Date.now();
    const expiresAt = new Date(now + CODE_TTL_MS);
    const ref = db.collection('qris_reservations').doc(String(payAmount));
    let reserved = false;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        const q = toMillis((snap.data() || {}).quarantineUntil);
        if (q && q > now) return; // masih aktif/karantina: tabrakan
      }
      tx.set(ref, {
        payAmount,
        kind: opts.kind === 'transfer' ? 'transfer' : 'qris',
        ...(opts.orderId ? { orderId: String(opts.orderId) } : {}),
        createdAt: new Date(now),
        expiresAt,
        quarantineUntil: new Date(now + CODE_TTL_MS + QUARANTINE_MS)
      });
      reserved = true;
    });
    if (!reserved) continue;

    // Reservasi kita pegang; pastikan tidak ada order aktif lama (QRIS
    // maupun transfer) yang memegang nominal persis sama. Bila ada,
    // reservasi dibiarkan mengkarantina nominal itu dan kita coba kode
    // lain — nominal tabrakan tidak pernah diterbitkan.
    const [qrisSnap, transferSnap] = await Promise.all([
      db.collection('orders').where('qrisPayAmount', '==', payAmount).limit(10).get(),
      db.collection('orders').where('transferPayAmount', '==', payAmount).limit(10).get()
    ]);
    const docs = [...(qrisSnap.docs || []), ...(transferSnap.docs || [])]
      .filter((d) => !opts.orderId || d.id !== String(opts.orderId));
    if (!payAmountClashes(docs, payAmount)) {
      return { qrisUniqueCode: code, qrisPayAmount: payAmount, qrisExpiresAt: expiresAt };
    }
  }

  const e = new Error('Kode unik pembayaran sedang penuh. Coba lagi sebentar.');
  e.code = 'QRIS_CODE_UNAVAILABLE';
  throw e;
}

module.exports = {
  allocateQrisCode,
  payAmountClashes,
  ACTIVE_PAYMENT_STATUSES,
  CODE_TTL_MS,
  QUARANTINE_MS,
  MAX_ATTEMPTS
};
