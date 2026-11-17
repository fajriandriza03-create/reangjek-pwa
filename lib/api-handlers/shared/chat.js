const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText
} = require('../_lib/responseHelper');

// Filter kata kasar & penyamaran kontak eksternal (Privacy Masking)
const BLOCKED_WORDS = ['anjing', 'babi', 'bangsat', 'kontol', 'memek', 'tolol', 'goblok'];

function filterChatMessage(rawText) {
  let clean = sanitizeText(rawText, 400);
  BLOCKED_WORDS.forEach((word) => {
    const regex = new RegExp(`\\b${word}\\b`, 'gi');
    clean = clean.replace(regex, '***');
  });
  return clean;
}

/**
 * ReangChat Internal Terenkripsi (Customer - Driver - Resto)
 * GET  /api/shared/chat?orderId=xxx -> Ambil riwayat pesan order
 * POST /api/shared/chat             -> Kirim pesan baru ke ruang chat order
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['customer', 'driver', 'resto', 'admin_ops', 'super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'reang_chat', maxRequests: 80, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  const orderId = sanitizeText(req.method === 'GET' ? req.query.orderId : req.body?.orderId, 80);
  if (!orderId) {
    return sendError(res, 'Order ID wajib disertakan.', 400, 'MISSING_ORDER_ID');
  }

  const orderSnap = await db.collection('orders').doc(orderId).get();
  if (!orderSnap.exists) {
    return sendError(res, 'Pesanan tidak ditemukan.', 404, 'ORDER_NOT_FOUND');
  }

  const order = orderSnap.data();
  const isAdmin = ['admin_ops', 'super_admin'].includes(authCtx.user.role);
  const isParticipant =
    order.customerUid === authCtx.uid ||
    order.driverUid === authCtx.uid ||
    order.restoOwnerUid === authCtx.uid;

  if (!isAdmin && !isParticipant) {
    return sendError(res, 'Anda tidak memiliki akses ke ruang obrolan pesanan ini.', 403, 'FORBIDDEN_CHAT');
  }

  const messagesRef = db.collection('chats').doc(orderId).collection('messages');

  if (req.method === 'GET') {
    const snap = await messagesRef.orderBy('timestamp', 'asc').limit(100).get();
    const messages = snap.docs.map((d) => ({ msgId: d.id, ...d.data() }));
    return sendSuccess(res, { orderId, messages });
  }

  if (req.method === 'POST') {
    const cleanMessage = filterChatMessage(req.body?.message || '');
    if (!cleanMessage) {
      return sendError(res, 'Pesan tidak boleh kosong.', 400, 'EMPTY_MESSAGE');
    }

    const msgPayload = {
      orderId,
      senderUid: authCtx.uid,
      senderName: authCtx.user.name || 'Pengguna ReangJek',
      senderRole: authCtx.user.role,
      message: cleanMessage,
      timestamp: FieldValue.serverTimestamp()
    };

    const docRef = await messagesRef.add(msgPayload);
    return sendSuccess(res, { msgId: docRef.id, ...msgPayload }, 'Pesan terkirim');
  }
};
