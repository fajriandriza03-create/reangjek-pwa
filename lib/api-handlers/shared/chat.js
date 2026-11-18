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

    // Kunci Otorisasi Ketat: Hanya customer pemilik order, driver yang bertugas, atau super_admin yang boleh akses chat
    const isParticipant =
      order.customerId === uid ||
      order.driverId === uid ||
      user.role === 'super_admin' ||
      user.role === 'admin_ops';

    if (!isParticipant) {
      return sendError(res, 'Akses ruang obrolan ditolak.', 403, 'FORBIDDEN_CHAT');
    }

    const chatCol = db.collection('orders').doc(orderId).collection('messages');

    if (req.method === 'GET') {
      const msgSnap = await chatCol.orderBy('createdAt', 'asc').limit(80).get();
      const messages = msgSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      return sendSuccess(res, { messages });
    }

    if (req.method === 'POST') {
      const cleanText = sanitizeText(req.body?.text || req.body?.message, 400);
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

      const actualRole = order.driverId === uid ? 'driver' : 'customer';
      const msgDoc = {
        senderId: uid,
        senderRole: actualRole,
        senderName: sanitizeText(user.name || (actualRole === 'driver' ? 'Mitra Driver' : 'Pelanggan'), 60),
        text: cleanText,
        imageUrl: cleanImage,
        createdAt: FieldValue.serverTimestamp()
      };

      const added = await chatCol.add(msgDoc);
      return sendSuccess(res, { messageId: added.id, message: { id: added.id, ...msgDoc } }, 201);
    }

    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  } catch (err) {
    return sendError(res, err.message || 'Gagal memproses chat.', 500, 'CHAT_ERROR');
  }
};
