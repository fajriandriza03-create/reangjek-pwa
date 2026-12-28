const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { logActivity } = require('./activity-log');

/**
 * Tiket bantuan mitra/pengguna.
 * POST /api/shared/support-ticket { category, subject, detail, orderId? }
 * GET  /api/shared/support-ticket -> tiket milik sendiri.
 * Foto bukti TIDAK diterima di sini (belum ada penyimpanan foto aman);
 * jangan kirim dokumen identitas lewat tiket.
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) return methodNotAllowed(res, ['GET', 'POST']);
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!checkRateLimit(req, res, { prefix: 'support_ticket', maxRequests: 20, windowMs: 60000, uid: authCtx.uid })) return;
  try {
    if (req.method === 'GET') {
      const snap = await db.collection('support_tickets')
        .where('uid', '==', authCtx.uid).limit(30).get();
      const tickets = snap.docs.map((d) => {
        const t = d.data() || {};
        return {
          id: d.id, category: t.category || '', subject: t.subject || '',
          detail: t.detail || '', orderId: t.orderId || '',
          status: t.status || 'open',
          createdAt: t.createdAt && t.createdAt._seconds
            ? new Date(t.createdAt._seconds * 1000).toISOString() : null
        };
      }).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      return sendSuccess(res, { tickets });
    }
    const body = req.body || {};
    const subject = sanitizeText(body.subject || '', 120);
    const detail = sanitizeText(body.detail || '', 1000);
    if (subject.length < 3 || detail.length < 5) {
      return sendError(res, 'Subjek dan detail kronologi wajib diisi jelas.', 400, 'BAD_REQUEST');
    }
    const ref = db.collection('support_tickets').doc();
    await ref.set({
      uid: authCtx.uid,
      role: authCtx.user.role || 'customer',
      category: sanitizeText(body.category || 'lainnya', 40),
      subject, detail,
      orderId: sanitizeText(body.orderId || '', 80),
      status: 'open',
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    await logActivity(authCtx, 'support_ticket_created', `Mengirim tiket bantuan: ${subject}`,
      { targetType: 'support_ticket', targetId: ref.id });
    return sendSuccess(res, { id: ref.id, status: 'open' }, 'Tiket laporan terkirim.', 201);
  } catch (err) {
    console.error('[shared/support-ticket]', err && err.message);
    return sendError(res, 'Tiket gagal diproses. Coba lagi sebentar.', 500, 'TICKET_ERROR');
  }
};
