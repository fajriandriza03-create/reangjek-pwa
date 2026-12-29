const { sendSuccess, sendError, methodNotAllowed } = require('../_lib/responseHelper');
const {
  db, FieldValue, requireOps, fail, parseLimit, sanitizeText, scrubText,
  tsToIso, sortByNewest, parseReason, activityDoc
} = require('./_shared');

/**
 * Pengumuman in-app Admin Operasional.
 *
 * GET  /api/ops/broadcast?limit=30 -> pengumuman terakhir (semua audiens).
 * POST /api/ops/broadcast { title, body, audience?, expiresInDays?, reason }
 *   audience: 'all' (default) | 'customer' | 'driver' | 'resto' |
 *             'lapak_umkm' | 'mitra' (driver+resto+lapak_umkm)
 *   reason WAJIB dan tercatat di activity_logs dalam transaksi yang sama.
 *
 * Pengumuman disimpan di koleksi `notifications` dan dibaca pengguna
 * lewat GET /api/customer/notifications (badge + daftar in-app, bukan
 * push/WA). Judul/isi dibersihkan dari nomor/nominal/tautan supaya
 * broadcast tidak jadi jalan mengirim nomor utuh atau janji uang.
 * Masa tayang 1-30 hari (default 7), sesudah itu tidak ditampilkan lagi.
 */

const AUDIENCES = ['all', 'customer', 'driver', 'resto', 'lapak_umkm', 'mitra'];

function mapBroadcast(doc) {
  const d = doc.data() || {};
  const expiresAt = tsToIso(d.expiresAt);
  return {
    id: doc.id,
    title: scrubText(d.title || '', 120),
    body: scrubText(d.body || '', 500),
    audience: AUDIENCES.includes(d.audience) ? d.audience : 'all',
    isActive: d.isActive !== false &&
      (!expiresAt || Date.parse(expiresAt) > Date.now()),
    createdAt: tsToIso(d.createdAt),
    expiresAt
  };
}

module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) return methodNotAllowed(res, ['GET', 'POST']);
  const authCtx = await requireOps(req, res, { write: req.method === 'POST' });
  if (!authCtx) return;

  try {
    if (req.method === 'GET') {
      const limit = parseLimit((req.query || {}).limit, 30, 50);
      const snap = await db.collection('notifications').limit(100).get();
      const broadcasts = sortByNewest(snap.docs.map(mapBroadcast)).slice(0, limit);
      return sendSuccess(res, {
        broadcasts,
        count: broadcasts.length,
        generatedAt: new Date().toISOString()
      });
    }

    const body = req.body || {};
    const title = scrubText(body.title || '', 120);
    const text = scrubText(body.body || body.message || '', 500);
    const audience = sanitizeText(body.audience || 'all', 30).toLowerCase();
    const reason = parseReason(body);
    let expiresInDays = Number(body.expiresInDays || 7);
    if (!Number.isFinite(expiresInDays)) expiresInDays = 7;
    expiresInDays = Math.max(1, Math.min(30, Math.floor(expiresInDays)));

    if (title.length < 3 || text.length < 5) {
      return sendError(res, 'Judul dan isi pengumuman wajib diisi jelas.', 400, 'BAD_REQUEST');
    }
    if (!AUDIENCES.includes(audience)) {
      return sendError(res, 'Audiens pengumuman tidak dikenali.', 400, 'INVALID_AUDIENCE');
    }
    if (!reason) {
      return sendError(res, 'Alasan wajib diisi (minimal 3 huruf) dan akan tercatat.', 400, 'REASON_REQUIRED');
    }

    const ref = db.collection('notifications').doc();
    const logRef = db.collection('activity_logs').doc();
    const expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000);

    await db.runTransaction(async (tx) => {
      tx.set(ref, {
        type: 'broadcast',
        title,
        body: text,
        audience,
        isActive: true,
        createdBy: authCtx.uid,
        createdByRole: authCtx.user.role || 'admin_ops',
        reason,
        createdAt: FieldValue.serverTimestamp(),
        expiresAt
      });
      tx.set(logRef, activityDoc(authCtx, 'ops_broadcast_created',
        `Mengumumkan "${title}" ke ${audience}. Alasan: ${reason}`,
        'broadcast', ref.id, { audience, expiresInDays }));
    });

    return sendSuccess(res, {
      id: ref.id,
      title,
      body: text,
      audience,
      expiresAt: expiresAt.toISOString()
    }, 'Pengumuman terkirim ke aplikasi.', 201);
  } catch (err) {
    return fail(res, err, '[OPS_BROADCAST_ERROR]');
  }
};
