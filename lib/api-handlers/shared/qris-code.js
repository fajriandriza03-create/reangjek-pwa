/**
 * QRIS statis + kode unik.
 * Nominal bayar = total + kode 1..999, unik di antara order QRIS yang
 * masih menunggu verifikasi, supaya mutasi mudah dicocokkan manual
 * oleh super admin. Kode tidak membuat status lunas otomatis.
 */

const CODE_TTL_MS = 30 * 60 * 1000; // 30 menit

async function allocateQrisCode(db, totalAmount) {
  const total = Math.max(0, Math.round(Number(totalAmount) || 0));
  for (let attempt = 0; attempt < 12; attempt++) {
    const code = 1 + Math.floor(Math.random() * 999);
    const payAmount = total + code;
    const clash = await db.collection('orders')
      .where('qrisPayAmount', '==', payAmount)
      .where('paymentStatus', '==', 'awaiting_qris_verification')
      .limit(1)
      .get();
    if (clash.empty) {
      return {
        qrisUniqueCode: code,
        qrisPayAmount: payAmount,
        qrisExpiresAt: new Date(Date.now() + CODE_TTL_MS)
      };
    }
  }
  // Sangat jarang: semua percobaan bentrok. Tetap beri kode, admin mencocokkan
  // dengan kode order; jangan gagalkan order pelanggan.
  const code = 1 + Math.floor(Math.random() * 999);
  return {
    qrisUniqueCode: code,
    qrisPayAmount: total + code,
    qrisExpiresAt: new Date(Date.now() + CODE_TTL_MS),
    qrisCodeCollisionRisk: true
  };
}

module.exports = { allocateQrisCode, CODE_TTL_MS };
