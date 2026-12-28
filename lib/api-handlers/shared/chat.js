const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText, validateSafeImageDataUrl } = require('../_lib/securityGuard');

module.exports = async function handler(req, res) {
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  const { uid, user } = authCtx;

  try {
    const orderId = sanitizeText(req.method === 'GET' ? req.query?.orderId : req.body?.orderId, 60);
    if (!orderId) return sendError(res, 'ID pesanan wajib diisi.', 400, 'BAD_REQUEST');

    const orderSnap = await db.collection('orders').doc(orderId).get();
    if (!orderSnap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
    const order = orderSnap.data();

    // Kunci Otorisasi Ketat: customer pemilik order, driver bertugas,
    // resto/lapak pemilik order (chat dalam aplikasi, tanpa nomor pembeli),
    // atau super_admin/admin_ops.
    let isRestoOwner = false;
    if ((user.role === 'resto' || user.role === 'lapak_umkm') && order.restoId) {
      const rq = await db.collection('resto_profiles')
        .where('ownerUid', '==', uid).limit(1).get();
      isRestoOwner = !rq.empty && rq.docs[0].id === order.restoId;
    }
    const isParticipant =
      order.customerId === uid ||
      order.driverId === uid ||
      isRestoOwner ||
      user.role === 'super_admin' ||
      user.role === 'admin_ops';

    if (!isParticipant) {
      return sendError(res, 'Akses ruang obrolan ditolak.', 403, 'FORBIDDEN_CHAT');
    }

    const chatCol = db.collection('orders').doc(orderId).collection('messages');

    if (req.method === 'GET') {
      const msgSnap = await chatCol.orderBy('createdAt', 'asc').limit(80).get();
      const unreadDocs = msgSnap.docs.filter(d => {
        const md = d.data() || {};
        return md.senderId && md.senderId !== uid && !md.read;
      });
      if (unreadDocs.length > 0) {
        const batch = db.batch();
        unreadDocs.forEach(d => {
          batch.update(d.ref, { read: true, readByReceiver: true, readAt: FieldValue.serverTimestamp() });
        });
        await batch.commit();
      }
      const freshSnap = unreadDocs.length > 0 ? await chatCol.orderBy('createdAt', 'asc').limit(80).get() : msgSnap;
      const messages = freshSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      return sendSuccess(res, { messages });
    }

    
function detectForbiddenContactOrScript(raw) {
  const s = String(raw || '');
  // Blokir tag HTML/script, event handler, javascript:, vbscript:, data:text/html
  if (/<\s*\/?\s*(script|iframe|object|embed|svg|math|img|link|style|meta|form|input|button)[^>]*>/i.test(s) ||
      /on[a-z]+\s*=|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html|&#x?[0-9a-f]+;|\\u003c/i.test(s)) {
    return 'Input mengandung karakter atau skrip berbahaya yang dilarang demi keamanan.';
  }
  // Bersihkan spasi/tanda hubung/titik untuk deteksi nomor HP / nomor kontak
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
  let t = String(raw || '');
  t = t.replace(/[<>]/g, '').replace(/[\x00-\x1F\x7F]/g, ' ').replace(/\s+/g, ' ').trim();
  return t.slice(0, 300);
}

    if (req.method === 'POST') {
      const currentOrderStatus = String(order.orderStatus || order.status || '').toUpperCase();
      if (currentOrderStatus === 'COMPLETED') {
        return sendError(res, 'Pesanan telah selesai. Chat dikunci dan hanya bisa dilihat.', 403, 'CHAT_ORDER_COMPLETED');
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

      const actualRole = isRestoOwner ? (user.role === 'lapak_umkm' ? 'lapak_umkm' : 'resto')
        : (order.driverId === uid ? 'driver' : 'customer');
      const msgDoc = {
        senderId: uid,
        senderRole: actualRole,
        senderName: sanitizeText(user.name || (actualRole === 'driver' ? 'Mitra Driver' : actualRole === 'lapak_umkm' ? 'Lapak UMKM' : actualRole === 'resto' ? 'Restoran' : 'Pelanggan'), 60),
        text: cleanText,
        imageUrl: cleanImage,
        read: false,
        readByReceiver: false,
        createdAt: FieldValue.serverTimestamp()
      };

      const added = await chatCol.add(msgDoc);
      return sendSuccess(res, { messageId: added.id, message: { id: added.id, ...msgDoc } }, 201);
    }

    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  } catch (err) {
    console.error('chat:', err && err.message);
    return sendError(res, 'Gagal memproses chat. Coba lagi sebentar.', 500, 'CHAT_ERROR');
  }
};
