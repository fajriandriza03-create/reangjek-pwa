const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText, validateSafeImageDataUrl } = require('../_lib/securityGuard');
const { canonicalStatusOf, driverIdOf } = require('./order-status');

/**
 * Chat pesanan dalam aplikasi.
 *
 * Akses HANYA peserta pesanan (pelanggan pemilik, driver bertugas,
 * resto/lapak pemilik) dan super_admin. Admin Operasional TIDAK bisa
 * membaca/menulis chat pesanan mana pun — penanganan komplain lewat
 * tiket (/api/ops/tickets), bukan isi chat.
 *
 * Respons memakai whitelist field: nomor HP, bukti bayar, dan metadata
 * lain yang mungkin tersimpan di dokumen pesan lama tidak pernah
 * dikeluarkan. Teks lama dibersihkan dari nomor/tautan kontak.
 */

function detectForbiddenContactOrScript(raw) {
  const s = String(raw || '');
  if (/<\s*\/?\s*(script|iframe|object|embed|svg|math|img|link|style|meta|form|input|button)[^>]*>/i.test(s) ||
      /on[a-z]+\s*=|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html|&#x?[0-9a-f]+;|\\u003c/i.test(s)) {
    return 'Input mengandung karakter atau skrip berbahaya yang dilarang demi keamanan.';
  }
  const digitsOnly = s.replace(/[^0-9+]/g, '');
  const onlyNums = s.replace(/[^0-9]/g, '');
  if (/(\+?62|0)8[0-9]{6,13}/.test(digitsOnly) || onlyNums.length >= 8) {
    return 'Demi keamanan transaksi, pengiriman nomor HP atau kontak pribadi tidak diizinkan di chat.';
  }
  if (/wa\.me\/|api\.whatsapp\.com|t\.me\/|instagram\.com\//i.test(s)) {
    return 'Demi keamanan transaksi, tautan kontak luar tidak diizinkan di chat.';
  }
  if (/(no\.?\s*hp|nomor\s*hp|nomer\s*hp|wa|whatsapp|tlp|telp|telepon|telegram|ig|instagram)\s*[:\-]?\s*[+0-9][0-9\s\-]{5,}/i.test(s)) {
    return 'Demi keamanan transaksi, pencantuman nomor HP atau kontak luar tidak diizinkan.';
  }
  return '';
}

function hardSanitizeChatText(raw) {
  return String(raw || '')
    .replace(/[<>]/g, '')
    .replace(/[\x00-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/** Bersihkan teks/nama keluaran dari nomor panjang & tautan kontak. */
function scrubOut(value, maxLength) {
  return sanitizeText(String(value == null ? '' : value), maxLength || 300)
    .replace(/https?:\/\/\S+/gi, '[tautan disembunyikan]')
    .replace(/\+?\d[\d\s.-]{6,}\d/g, '[nomor disembunyikan]')
    .replace(/\d{8,}/g, '[nomor disembunyikan]');
}

function tsToIso(value) {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value.toDate().toISOString();
  if (value._seconds) return new Date(value._seconds * 1000).toISOString();
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/** Whitelist satu pesan: tanpa nomor, bukti, atau metadata mentah. */
function mapMessage(doc) {
  const d = (doc && typeof doc.data === 'function' ? doc.data() : doc) || {};
  const imageUrl = typeof d.imageUrl === 'string' &&
    /^data:image\/(jpeg|jpg|png|webp);base64,/.test(d.imageUrl)
    ? d.imageUrl : null;
  return {
    id: (doc && doc.id) || d.id || '',
    senderId: sanitizeText(d.senderId || '', 80),
    senderRole: sanitizeText(d.senderRole || '', 30),
    senderName: scrubOut(d.senderName || '', 60),
    text: scrubOut(d.text || '', 300),
    imageUrl,
    read: Boolean(d.read),
    createdAt: tsToIso(d.createdAt)
  };
}

module.exports = async function handler(req, res) {
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  const { uid, user } = authCtx;

  try {
    const orderId = sanitizeText(req.method === 'GET' ? req.query?.orderId : req.body?.orderId, 60);
    if (!orderId) return sendError(res, 'ID pesanan wajib diisi.', 400, 'BAD_REQUEST');

    const orderSnap = await db.collection('orders').doc(orderId).get();
    if (!orderSnap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
    const order = orderSnap.data() || {};

    let isRestoOwner = false;
    if ((user.role === 'resto' || user.role === 'lapak_umkm') && order.restoId) {
      const rq = await db.collection('resto_profiles')
        .where('ownerUid', '==', uid).limit(1).get();
      isRestoOwner = !rq.empty && rq.docs[0].id === order.restoId;
    }
    const isSuperAdmin = user.role === 'super_admin';
    const isParticipant =
      order.customerId === uid ||
      driverIdOf(order) === uid ||
      isRestoOwner;
    // admin_ops sengaja tidak termasuk: bukan peserta, bukan super admin.
    if (!isParticipant && !isSuperAdmin) {
      return sendError(res, 'Akses ruang obrolan ditolak.', 403, 'FORBIDDEN_CHAT');
    }

    const chatCol = db.collection('orders').doc(orderId).collection('messages');

    if (req.method === 'GET') {
      // 80 pesan TERBARU (desc lalu dibalik), bukan 80 tertua yang
      // membuat pesan baru tidak pernah tampil sesudah chat panjang.
      const msgSnapDesc = await chatCol.orderBy('createdAt', 'desc').limit(80).get();
      const msgSnap = { docs: [...msgSnapDesc.docs].reverse() };
      // Hanya peserta penerima yang menandai terbaca; super admin yang
      // memantau tidak mengubah status baca peserta.
      const unreadDocs = isParticipant ? msgSnap.docs.filter((d) => {
        const md = d.data() || {};
        return md.senderId && md.senderId !== uid && !md.read;
      }) : [];
      if (unreadDocs.length > 0) {
        const batch = db.batch();
        unreadDocs.forEach((d) => {
          batch.update(d.ref, { read: true, readByReceiver: true, readAt: FieldValue.serverTimestamp() });
        });
        await batch.commit();
      }
      const messages = msgSnap.docs.map((d) => {
        const mapped = mapMessage(d);
        if (unreadDocs.some((u) => u.id === d.id)) mapped.read = true;
        return mapped;
      });
      return sendSuccess(res, { messages });
    }

    if (req.method === 'POST') {
      const chatStatus = canonicalStatusOf(order);
      if (chatStatus === 'completed' || chatStatus === 'cancelled') {
        return sendError(res, chatStatus === 'completed'
          ? 'Pesanan telah selesai. Chat dikunci dan hanya bisa dilihat.'
          : 'Pesanan telah dibatalkan. Chat dikunci dan hanya bisa dilihat.',
          403, 'CHAT_ORDER_CLOSED');
      }
      const rawInput = String(req.body?.text ?? req.body?.message ?? '');
      const secViolation = detectForbiddenContactOrScript(rawInput);
      if (secViolation) {
        return sendError(res, secViolation, 400, 'CHAT_SECURITY_BLOCKED');
      }
      const cleanText = hardSanitizeChatText(sanitizeText(rawInput, 300));
      let cleanImage = null;
      if (req.body?.imageUrl) {
        const imgCheck = validateSafeImageDataUrl(req.body.imageUrl, 850000);
        if (!imgCheck.valid) {
          return sendError(res, imgCheck.error, 400, 'INVALID_CHAT_IMAGE');
        }
        cleanImage = imgCheck.cleanDataUrl;
      }
      if (!cleanText && !cleanImage) {
        return sendError(res, 'Pesan teks atau foto tidak boleh kosong.', 400, 'EMPTY_MESSAGE');
      }

      const actualRole = isSuperAdmin && !isParticipant ? 'super_admin'
        : isRestoOwner ? (user.role === 'lapak_umkm' ? 'lapak_umkm' : 'resto')
        : driverIdOf(order) === uid ? 'driver' : 'customer';
      const fallbackName = {
        super_admin: 'Super Admin', driver: 'Mitra Driver',
        lapak_umkm: 'Lapak UMKM', resto: 'Restoran', customer: 'Pelanggan'
      }[actualRole];
      const msgDoc = {
        senderId: uid,
        senderRole: actualRole,
        senderName: scrubOut(user.name || fallbackName, 60) || fallbackName,
        text: cleanText,
        imageUrl: cleanImage,
        read: false,
        readByReceiver: false,
        createdAt: FieldValue.serverTimestamp()
      };

      const added = await chatCol.add(msgDoc);
      return sendSuccess(res, {
        messageId: added.id,
        message: mapMessage({ id: added.id, ...msgDoc, createdAt: new Date().toISOString() })
      }, 'Pesan terkirim.', 201);
    }

    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  } catch (err) {
    console.error('chat:', err && err.message);
    return sendError(res, 'Gagal memproses chat. Coba lagi sebentar.', 500, 'CHAT_ERROR');
  }
};
