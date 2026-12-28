const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');

/**
 * Notifikasi pelanggan ReangJek (tahap 2).
 * GET /api/customer/notifications
 *
 * JUJUR SOAL BATASANNYA:
 * - Belum ada koleksi `notifications` yang terbukti di repo, jadi daftar ini
 *   DITURUNKAN dari order milik pengguna yang sedang login (satu notifikasi
 *   per order, isinya mengikuti status order terakhir).
 * - Ini BUKAN push notification: tidak ada yang dikirim ke HP saat status
 *   berubah; daftar baru berubah saat beranda memanggil endpoint ini lagi.
 * - Status baca disimpan di users/{uid}.readNotificationIds (maks 100 id
 *   terakhir) lewat POST { action:'mark_read', ids? } — tanpa ids berarti
 *   semua notifikasi saat ini ditandai terbaca. unreadCount = yang belum
 *   terbaca menurut catatan itu.
 * - Query dibatasi 30 order tanpa orderBy (menghindari composite index),
 *   lalu diurutkan di memori. Kalau order pengguna lebih dari 30, order
 *   lama di luar 30 hasil query tidak ikut tampil.
 */

// Order yang masih berjalan; dipakai untuk unreadCount (lihat catatan di atas).
const ACTIVE_STATUSES = new Set([
  'waiting_resto',
  'searching_driver',
  'driver_assigned',
  'driver_arrived',
  'picked_up',
  'on_trip',
  'in_progress'
]);

// Judul + isi sederhana per status order. `code` boleh kosong.
function orderText(status, code) {
  const label = code ? `Pesanan ${code}` : 'Pesanan Anda';
  switch (status) {
    case 'waiting_resto':
      return { judul: 'Menunggu resto', isi: `${label} sedang menunggu konfirmasi resto.` };
    case 'searching_driver':
      return { judul: 'Mencari driver', isi: `${label} sedang dicarikan driver.` };
    case 'driver_assigned':
      return { judul: 'Sudah dapat driver', isi: `${label} sudah dapat driver. Driver akan segera berangkat.` };
    case 'driver_arrived':
      return { judul: 'Driver sudah sampai', isi: `Driver untuk ${label.toLowerCase()} sudah sampai di titik jemput.` };
    case 'picked_up':
    case 'on_trip':
    case 'in_progress':
      return { judul: 'Sedang berjalan', isi: `${label} sedang dalam perjalanan.` };
    case 'completed':
      return { judul: 'Pesanan selesai', isi: `${label} sudah selesai. Terima kasih sudah memakai ReangJek.` };
    case 'cancelled':
      return { judul: 'Pesanan dibatalkan', isi: `${label} dibatalkan.` };
    default:
      return { judul: 'Status pesanan', isi: `${label} sedang diproses.` };
  }
}

// Kalimat tambahan soal pembayaran QRIS, hanya bila status bayarnya relevan.
// Mengembalikan null bila tidak ada yang perlu disampaikan.
function paymentText(paymentStatus) {
  switch (paymentStatus) {
    case 'awaiting_qris_verification':
      return 'Pembayaran QRIS sedang dicek.';
    case 'proof_uploaded':
      return 'Bukti bayar sudah terkirim dan sedang dicek.';
    case 'paid_verified':
    case 'paid':
    case 'verified':
      return 'Pembayaran QRIS sudah sah.';
    case 'qris_rejected':
    case 'proof_rejected':
      return 'Bukti bayar belum diterima. Silakan cek lagi atau hubungi bantuan.';
    default:
      return null;
  }
}

function isPaymentRejected(paymentStatus) {
  return paymentStatus === 'qris_rejected' || paymentStatus === 'proof_rejected';
}

// Ubah nilai waktu Firestore (Timestamp / {_seconds} / Date / string / angka)
// menjadi milidetik. 0 bila tidak terbaca.
function toMillis(value) {
  if (!value) return 0;
  if (typeof value.toDate === 'function') {
    const t = value.toDate().getTime();
    return Number.isFinite(t) ? t : 0;
  }
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : 0;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : 0;
  }
  const seconds = value._seconds != null ? value._seconds : value.seconds;
  if (typeof seconds === 'number') {
    const nanos = typeof value._nanoseconds === 'number' ? value._nanoseconds : 0;
    return seconds * 1000 + Math.floor(nanos / 1e6);
  }
  return 0;
}

function toIsoOrNull(value) {
  const ms = toMillis(value);
  return ms > 0 ? new Date(ms).toISOString() : null;
}

/**
 * Serializer aman (whitelist): hanya field di bawah yang keluar.
 * SENGAJA TIDAK ADA: alamat lengkap, nomor HP, nama driver, bukti bayar,
 * koordinat, dan field order lain apa pun. Query sudah dibatasi ke order
 * milik uid yang login, jadi ini hanya data pengguna itu sendiri.
 */
function toNotification(doc) {
  const o = doc.data() || {};
  const orderId = doc.id;
  const orderCode = sanitizeText(typeof o.orderCode === 'string' ? o.orderCode : '', 30);
  const serviceType = sanitizeText(
    typeof (o.serviceType || o.service) === 'string' ? (o.serviceType || o.service) : '',
    30
  ).toLowerCase();
  const status = sanitizeText(typeof o.status === 'string' ? o.status : '', 40);
  const paymentStatus = sanitizeText(typeof o.paymentStatus === 'string' ? o.paymentStatus : '', 40);

  const base = orderText(status, orderCode);
  let judul = base.judul;
  let isi = base.isi;

  const pay = paymentText(paymentStatus);
  if (pay) {
    isi = `${isi} ${pay}`;
    // Bukti bayar ditolak butuh tindakan pengguna, jadi jadikan judul —
    // kecuali order sudah selesai/dibatalkan, status akhir itu yang utama.
    if (isPaymentRejected(paymentStatus) && status !== 'completed' && status !== 'cancelled') {
      judul = 'Pembayaran belum sah';
    }
  }

  return {
    id: `${orderId}:${status || 'unknown'}`,
    type: 'order',
    orderId,
    orderCode,
    serviceType,
    status,
    paymentStatus,
    judul,
    isi,
    // Alias bahasa Inggris untuk klien yang memakai nama field ini.
    title: judul,
    body: isi,
    createdAt: toIsoOrNull(o.updatedAt || o.createdAt)
  };
}

module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;

  if (!checkRateLimit(req, res, {
    prefix: 'customer_notifications',
    maxRequests: 60,
    windowMs: 60 * 1000,
    uid: authCtx.uid
  })) {
    return;
  }

  try {
    const userRef = db.collection('users').doc(authCtx.uid);
    if (req.method === 'POST') {
      const body = req.body || {};
      if (!['mark_read', 'mark_all_read'].includes(body.action)) {
        return sendError(res, 'Aksi tidak dikenali.', 400, 'UNKNOWN_ACTION');
      }
      let ids = Array.isArray(body.ids)
        ? body.ids.filter((x) => typeof x === 'string').map((x) => sanitizeText(x, 120)).slice(0, 100)
        : (typeof body.id === 'string' && body.id ? [sanitizeText(body.id, 120)] : null);
      if (!ids) {
        const snapAll = await db.collection('orders')
          .where('customerId', '==', authCtx.uid).limit(30).get();
        ids = snapAll.docs.map((d) => toNotification(d).id);
      }
      const userSnap = await userRef.get();
      const prev = userSnap.exists && Array.isArray((userSnap.data() || {}).readNotificationIds)
        ? (userSnap.data() || {}).readNotificationIds : [];
      const merged = [...new Set([...prev, ...ids])].slice(-100);
      await userRef.set({
        readNotificationIds: merged,
        notificationsReadAt: FieldValue.serverTimestamp()
      }, { merge: true });
      return sendSuccess(res, { readNotificationIds: merged }, 'Notifikasi ditandai terbaca.');
    }
    // Tanpa orderBy supaya tidak butuh composite index; urut di memori
    // dari createdAt order (terbaru dulu), sama seperti customer/order-list.
    const snap = await db.collection('orders')
      .where('customerId', '==', authCtx.uid)
      .limit(30)
      .get();

    const docs = snap.docs.slice().sort((a, b) => {
      const aData = a.data() || {};
      const bData = b.data() || {};
      return toMillis(bData.createdAt) - toMillis(aData.createdAt);
    });

    const userSnap = await userRef.get();
    const readIds = new Set(userSnap.exists && Array.isArray((userSnap.data() || {}).readNotificationIds)
      ? (userSnap.data() || {}).readNotificationIds : []);
    const notifications = docs.map(toNotification)
      .map((n) => ({ ...n, read: readIds.has(n.id), isActive: ACTIVE_STATUSES.has(n.status) }));
    const unreadCount = notifications.filter((n) => !n.read).length;

    return sendSuccess(res, { notifications, unreadCount });
  } catch (err) {
    console.error('[customer/notifications]', err);
    return sendError(res, 'Gagal memuat notifikasi. Silakan coba lagi.', 500, 'SERVER_ERROR');
  }
};
