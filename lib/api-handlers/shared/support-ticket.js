const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { logActivity } = require('./activity-log');

/**
 * Tiket bantuan mitra/pengguna.
 * POST /api/shared/support-ticket { category, subject, detail, orderId? }
 * GET  /api/shared/support-ticket -> tiket milik sendiri, termasuk
 *      balasan Admin Operasional (replies/adminReply) dan alasan
 *      penutupan (closeReason) bila tiket sudah ditutup ops.
 * Admin Ops melihat & membalas tiket ini lewat /api/ops/tickets
 * (source 'support_ticket') dengan nomor tersamar; tidak ada nomor
 * WhatsApp yang dipertukarkan lewat tiket.
 * Foto bukti TIDAK diterima di sini (belum ada penyimpanan foto aman);
 * jangan kirim dokumen identitas lewat tiket.
 */

function tsToIso(value) {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value.toDate().toISOString();
  if (value._seconds) return new Date(value._seconds * 1000).toISOString();
  if (value.seconds) return new Date(value.seconds * 1000).toISOString();
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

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
        const replies = (Array.isArray(t.replies) ? t.replies : []).slice(-20)
          .map((r) => ({
            byRole: sanitizeText((r && r.byRole) || 'admin_ops', 30),
            message: sanitizeText((r && r.message) || '', 500),
            at: tsToIso(r && r.at)
          }));
        return {
          id: d.id,
          category: sanitizeText(t.category || '', 40),
          subject: sanitizeText(t.subject || '', 120),
          detail: sanitizeText(t.detail || '', 1000),
          orderId: sanitizeText(t.orderId || '', 80),
          status: sanitizeText(t.status || 'open', 30),
          replies,
          adminReply: sanitizeText(t.adminReply || '', 500),
          closeReason: sanitizeText(t.closeReason || '', 300),
          createdAt: tsToIso(t.createdAt),
          updatedAt: tsToIso(t.updatedAt),
          repliedAt: tsToIso(t.repliedAt),
          closedAt: tsToIso(t.closedAt)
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
      replies: [],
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
