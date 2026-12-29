const crypto = require('crypto');
const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { canonicalStatusOf } = require('../shared/order-status');

/**
 * Notifikasi in-app ReangJek.
 *
 * GET  /api/customer/notifications
 * GET  /api/customer/notifications?since=<ISO>   (hanya yang lebih baru;
 *        unreadCount tetap total supaya badge benar)
 *      Header If-None-Match: <etag dari respons sebelumnya> -> 304
 *        tanpa isi bila tidak ada perubahan (polling hemat).
 * POST /api/customer/notifications { action:'mark_read', id?|ids? }
 * POST /api/customer/notifications { action:'mark_all_read' }
 *
 * Sumber daftar:
 * 1. Order milik pengguna yang login (satu notifikasi per order, isinya
 *    mengikuti status kanonis terakhir; id `orderId:status`, jadi status
 *    berubah = notifikasi baru yang belum terbaca).
 * 2. Pengumuman Admin Ops dari koleksi `notifications` (type broadcast)
 *    yang audiensnya cocok dengan peran pengguna dan belum kedaluwarsa;
 *    id `broadcast:<id>`.
 * Ini BUKAN push: daftar berubah saat aplikasi memanggil endpoint ini.
 *
 * Status baca di users/{uid}.readNotificationIds (maks 200 id terakhir,
 * ditulis dalam transaksi supaya tandai-terbaca bersamaan tidak saling
 * menimpa). unreadCount dihitung dari daftar yang sama dengan yang
 * dikirim, jadi badge dan isi daftar selalu sepakat.
 */

const ACTIVE_STATUSES = new Set([
  'waiting_resto',
  'searching_driver',
  'driver_assigned',
  'driver_arrived',
  'shopping_in_progress',
  'picked_up',
  'on_the_way'
]);
const MAX_READ_IDS = 200;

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
    case 'shopping_in_progress':
      return { judul: 'Driver sedang belanja', isi: `${label} sedang dibelanjakan driver.` };
    case 'picked_up':
    case 'on_the_way':
      return { judul: 'Sedang berjalan', isi: `${label} sedang dalam perjalanan.` };
    case 'completed':
      return { judul: 'Pesanan selesai', isi: `${label} sudah selesai. Terima kasih sudah memakai ReangJek.` };
    case 'cancelled':
      return { judul: 'Pesanan dibatalkan', isi: `${label} dibatalkan.` };
    default:
      return { judul: 'Status pesanan', isi: `${label} sedang diproses.` };
  }
}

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
 * Serializer aman (whitelist) notifikasi order: SENGAJA TIDAK ADA alamat
 * lengkap, nomor HP, nama driver, bukti bayar, koordinat, atau nominal.
 */
function toOrderNotification(doc) {
  const o = doc.data() || {};
  const orderId = doc.id;
  const orderCode = sanitizeText(typeof o.orderCode === 'string' ? o.orderCode : '', 30);
  const serviceType = sanitizeText(
    typeof (o.serviceType || o.service) === 'string' ? (o.serviceType || o.service) : '',
    30
  ).toLowerCase();
  const status = canonicalStatusOf(o);
  const paymentStatus = sanitizeText(typeof o.paymentStatus === 'string' ? o.paymentStatus : '', 40);

  const base = orderText(status, orderCode);
  let judul = base.judul;
  let isi = base.isi;

  const pay = paymentText(paymentStatus);
  if (pay) {
    isi = `${isi} ${pay}`;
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
    title: judul,
    body: isi,
    createdAt: toIsoOrNull(o.updatedAt || o.createdAt)
  };
}

function audiencesFor(role) {
  const audiences = ['all'];
  if (role) audiences.push(role);
  if (['driver', 'resto', 'lapak_umkm'].includes(role)) audiences.push('mitra');
  return audiences;
}

function toBroadcastNotification(doc) {
  const d = doc.data() || {};
  const judul = sanitizeText(d.title || '', 120);
  const isi = sanitizeText(d.body || '', 500);
  return {
    id: `broadcast:${doc.id}`,
    type: 'broadcast',
    orderId: '',
    orderCode: '',
    serviceType: '',
    status: '',
    paymentStatus: '',
    judul,
    isi,
    title: judul,
    body: isi,
    createdAt: toIsoOrNull(d.createdAt)
  };
}

/** Seluruh notifikasi pengguna (order + broadcast), terbaru dulu. */
async function loadNotifications(authCtx) {
  const role = (authCtx.user && authCtx.user.role) || 'customer';
  const [orderSnap, broadcastSnap] = await Promise.all([
    db.collection('orders').where('customerId', '==', authCtx.uid).limit(30).get(),
    db.collection('notifications')
      .where('audience', 'in', audiencesFor(role)).limit(30).get()
      .catch(() => ({ docs: [] }))
  ]);

  const nowMs = Date.now();
  const broadcasts = broadcastSnap.docs
    .filter((doc) => {
      const d = doc.data() || {};
      if (d.type && d.type !== 'broadcast') return false;
      if (d.isActive === false) return false;
      const expiresMs = toMillis(d.expiresAt);
      return !expiresMs || expiresMs > nowMs;
    })
    .map(toBroadcastNotification);

  return orderSnap.docs.map(toOrderNotification)
    .concat(broadcasts)
    .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
}

function etagFor(notifications, unreadCount) {
  const basis = notifications
    .map((n) => `${n.id}|${n.read ? 1 : 0}|${n.createdAt || ''}`)
    .join(';') + `#${unreadCount}`;
  return '"' + crypto.createHash('sha1').update(basis).digest('hex').slice(0, 24) + '"';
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
        ? body.ids.filter((x) => typeof x === 'string')
          .map((x) => sanitizeText(x, 120)).filter(Boolean).slice(0, 100)
        : (typeof body.id === 'string' && body.id ? [sanitizeText(body.id, 120)] : null);
      if (!ids || body.action === 'mark_all_read') {
        // Semua yang sedang tampil: order + broadcast, bukan order saja.
        ids = (await loadNotifications(authCtx)).map((n) => n.id);
      }
      const merged = await db.runTransaction(async (tx) => {
        const userSnap = await tx.get(userRef);
        const prev = userSnap.exists &&
          Array.isArray((userSnap.data() || {}).readNotificationIds)
          ? (userSnap.data() || {}).readNotificationIds : [];
        const next = [...new Set([...prev, ...ids])].slice(-MAX_READ_IDS);
        tx.set(userRef, {
          readNotificationIds: next,
          notificationsReadAt: FieldValue.serverTimestamp()
        }, { merge: true });
        return next;
      });
      return sendSuccess(res, { readNotificationIds: merged }, 'Notifikasi ditandai terbaca.');
    }

    const sinceRaw = sanitizeText((req.query || {}).since || '', 40);
    let sinceMs = 0;
    if (sinceRaw) {
      sinceMs = Date.parse(sinceRaw);
      if (!Number.isFinite(sinceMs)) {
        return sendError(res, 'Parameter since harus tanggal ISO yang valid.', 400, 'INVALID_SINCE');
      }
    }

    const [all, userSnap] = await Promise.all([
      loadNotifications(authCtx),
      userRef.get()
    ]);
    const readIds = new Set(userSnap.exists &&
      Array.isArray((userSnap.data() || {}).readNotificationIds)
      ? (userSnap.data() || {}).readNotificationIds : []);
    const withRead = all.map((n) => ({
      ...n,
      read: readIds.has(n.id),
      isActive: ACTIVE_STATUSES.has(n.status)
    }));
    const unreadCount = withRead.filter((n) => !n.read).length;

    const etag = etagFor(withRead, unreadCount);
    if (typeof res.setHeader === 'function') {
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'private, no-cache');
    }
    const ifNoneMatch = String(
      (req.headers && (req.headers['if-none-match'] || req.headers['If-None-Match'])) || '');
    if (!sinceRaw && ifNoneMatch && ifNoneMatch.split(',').map((s) => s.trim()).includes(etag)) {
      return res.status(304).end();
    }

    const notifications = sinceMs
      ? withRead.filter((n) => toMillis(n.createdAt) > sinceMs)
      : withRead;
    return sendSuccess(res, {
      notifications,
      unreadCount,
      serverTime: new Date().toISOString()
    });
  } catch (err) {
    console.error('[customer/notifications]', err);
    return sendError(res, 'Gagal memuat notifikasi. Silakan coba lagi.', 500, 'SERVER_ERROR');
  }
};
