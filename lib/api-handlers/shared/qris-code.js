/**
 * QRIS statis + kode unik, keamanan diperkuat (Yuti 2026-12-23):
 * - kode dari crypto.randomInt (CSPRNG), tidak berurutan, tidak bisa
 *   ditebak dari order lain;
 * - nominal persis dicadangkan ATOMIK di qris_reservations/{payAmount}
 *   lewat transaksi: dua order aktif tidak bisa memegang nominal sama;
 * - masa berlaku 30 menit + karantina 24 jam sebelum nominal yang sama
 *   boleh dipakai ulang, supaya mutasi lama tidak tertukar order baru;
 * - kode terikat snapshot order (total+kode=nominal); mengubah total
 *   setelah kode terbit harus menerbitkan kode baru (kode lama batal
 *   karena nominal snapshot tidak lagi cocok).
 */
const crypto = require('crypto');

const CODE_TTL_MS = 30 * 60 * 1000;
const QUARANTINE_MS = 24 * 60 * 60 * 1000;

async function allocateQrisCode(db, totalAmount) {
  const total = Math.max(0, Math.round(Number(totalAmount) || 0));
  for (let attempt = 0; attempt < 20; attempt++) {
    const code = crypto.randomInt(1, 1000);
    const payAmount = total + code;
    const now = Date.now();
    const expiresAt = new Date(now + CODE_TTL_MS);
    const ref = db.collection('qris_reservations').doc(String(payAmount));
    let reserved = false;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        const d = snap.data() || {};
        const q = d.quarantineUntil && typeof d.quarantineUntil.toMillis === 'function'
          ? d.quarantineUntil.toMillis() : Date.parse(d.quarantineUntil || 0);
        if (q && q > now) return;
      }
      tx.set(ref, {
        payAmount,
        createdAt: new Date(now),
        expiresAt,
        quarantineUntil: new Date(now + CODE_TTL_MS + QUARANTINE_MS)
      });
      reserved = true;
    });
    if (!reserved) continue;
    const clash = await db.collection('orders')
      .where('qrisPayAmount', '==', payAmount)
      .where('paymentStatus', '==', 'awaiting_qris_verification')
      .limit(1).get();
    if (clash.empty) return { qrisUniqueCode: code, qrisPayAmount: payAmount, qrisExpiresAt: expiresAt };
  }
  const code = crypto.randomInt(1, 1000);
  return {
    qrisUniqueCode: code,
    qrisPayAmount: total + code,
    qrisExpiresAt: new Date(Date.now() + CODE_TTL_MS),
    qrisCodeCollisionRisk: true
  };
}

module.exports = { allocateQrisCode, CODE_TTL_MS, QUARANTINE_MS };
