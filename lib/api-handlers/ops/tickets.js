const { sendSuccess, sendError, methodNotAllowed } = require('../_lib/responseHelper');
const {
  db, FieldValue, requireOps, fail, parseLimit, sanitizeText, scrubText, cleanName,
  maskPhone, tsToIso, sortByNewest, parseReason, activityDoc, codedError
} = require('./_shared');

/**
 * Tiket/komplain + SOS Admin Operasional.
 *
 * GET /api/ops/tickets?limit=50
 *   Sumber: sos_alerts (darurat), order_reports (komplain order), dan
 *   support_tickets (tiket bantuan mitra/pengguna). Nomor HP tersamar;
 *   isi pesan dibersihkan dari nomor/nominal/tautan. Titik SOS hanya
 *   dikirim selama SOS masih terbuka (pelapor meminta bantuan darurat);
 *   sesudah ditutup koordinatnya tidak dikeluarkan lagi.
 *
 * POST /api/ops/tickets { source, id, action, reason, message? }
 *   source: 'sos' | 'order_report' | 'support_ticket'
 *   action: 'mark_handled' (tandai ditangani) | 'reply' (balas, message
 *           wajib) | 'close' (tutup/selesaikan)
 *   reason WAJIB untuk semua aksi dan tercatat di activity_logs dalam
 *   transaksi yang sama. Balasan tersimpan di dokumen tiket (replies +
 *   adminReply) dan terlihat pemilik tiket lewat GET
 *   /api/shared/support-ticket; tidak ada nomor/WA yang dipertukarkan.
 *   Tiket yang sudah tertutup tidak bisa diubah lagi (409).
 */

const SOURCES = {
  sos: {
    collection: 'sos_alerts',
    openStatuses: ['OPEN', 'IN_PROGRESS'],
    handledStatus: 'IN_PROGRESS',
    closedStatus: 'RESOLVED',
    defaultStatus: 'OPEN'
  },
  order_report: {
    collection: 'order_reports',
    openStatuses: ['open', 'in_progress'],
    handledStatus: 'in_progress',
    closedStatus: 'resolved',
    defaultStatus: 'open'
  },
  support_ticket: {
    collection: 'support_tickets',
    openStatuses: ['open', 'in_progress'],
    handledStatus: 'in_progress',
    closedStatus: 'closed',
    defaultStatus: 'open'
  }
};

function mapReplies(d) {
  const list = Array.isArray(d.replies) ? d.replies : [];
  return list.slice(-20).map((r) => ({
    byRole: sanitizeText((r && r.byRole) || 'admin_ops', 30),
    message: scrubText((r && r.message) || '', 500),
    at: tsToIso(r && r.at)
  }));
}

function baseTicket(doc, source) {
  const d = doc.data() || {};
  return {
    id: doc.id,
    source,
    status: sanitizeText(d.status || SOURCES[source].defaultStatus, 30),
    replies: mapReplies(d),
    adminReply: scrubText(d.adminReply || '', 500),
    handledNote: scrubText(d.opsNote || d.adminNote || '', 300),
    closeReason: scrubText(d.closeReason || '', 300),
    createdAt: tsToIso(d.createdAt),
    updatedAt: tsToIso(d.updatedAt)
  };
}

function mapSos(doc) {
  const d = doc.data() || {};
  const ticket = baseTicket(doc, 'sos');
  const stillOpen = SOURCES.sos.openStatuses.includes(ticket.status);
  return {
    ...ticket,
    reporterName: cleanName(d.reporterName),
    reporterRole: sanitizeText(d.role || '', 30),
    phoneMasked: maskPhone(d.phone || ''),
    orderId: sanitizeText(d.orderId || '', 80),
    orderCode: '',
    category: 'sos',
    subject: 'SOS darurat',
    message: scrubText(d.message || '', 300),
    // Koordinat persis hanya selama SOS terbuka.
    lat: stillOpen && Number.isFinite(Number(d.lat)) ? Number(d.lat) : null,
    lng: stillOpen && Number.isFinite(Number(d.lng)) ? Number(d.lng) : null
  };
}

function mapReport(doc) {
  const d = doc.data() || {};
  return {
    ...baseTicket(doc, 'order_report'),
    reporterName: cleanName(d.reporterName || d.customerName || d.name),
    reporterRole: sanitizeText(d.reporterRole || d.role || '', 30),
    phoneMasked: maskPhone(d.reporterPhone || d.customerPhone || d.phone || ''),
    orderId: sanitizeText(d.orderId || '', 80),
    orderCode: sanitizeText(d.orderCode || '', 30),
    category: 'komplain_order',
    subject: 'Komplain pesanan',
    message: scrubText(d.message || d.description || d.reason || d.complaint || '', 300),
    lat: null,
    lng: null
  };
}

function mapSupportTicket(doc, reporter) {
  const d = doc.data() || {};
  return {
    ...baseTicket(doc, 'support_ticket'),
    reporterName: cleanName((reporter && reporter.name) || ''),
    reporterRole: sanitizeText(d.role || (reporter && reporter.role) || '', 30),
    phoneMasked: maskPhone((reporter && reporter.phone) || ''),
    orderId: sanitizeText(d.orderId || '', 80),
    orderCode: '',
    category: sanitizeText(d.category || 'lainnya', 40),
    subject: scrubText(d.subject || '', 120),
    message: scrubText(d.detail || '', 500),
    lat: null,
    lng: null
  };
}

/** Nama + nomor tersamar pemilik tiket dukungan, best-effort satu batch. */
async function reportersFor(ticketDocs) {
  const map = new Map();
  const uids = [...new Set(ticketDocs
    .map((doc) => (doc.data() || {}).uid)
    .filter((uid) => typeof uid === 'string' && uid))].slice(0, 50);
  if (!uids.length || typeof db.getAll !== 'function') return map;
  try {
    const snaps = await db.getAll(...uids.map((uid) => db.collection('users').doc(uid)));
    snaps.forEach((snap) => {
      if (snap && snap.exists) map.set(snap.id, snap.data() || {});
    });
  } catch (_) { /* nama pelapor pelengkap; daftar tiket tetap jalan */ }
  return map;
}

async function handleGet(req, res) {
  const limit = parseLimit((req.query || {}).limit, 50, 100);
  const [sosOpenSnap, reportOpenSnap, ticketOpenSnap,
    sosDoneSnap, reportDoneSnap, ticketDoneSnap] = await Promise.all([
    db.collection('sos_alerts').where('status', 'in', SOURCES.sos.openStatuses).limit(limit).get(),
    db.collection('order_reports').where('status', 'in', SOURCES.order_report.openStatuses).limit(limit).get(),
    db.collection('support_tickets').where('status', 'in', SOURCES.support_ticket.openStatuses).limit(limit).get(),
    db.collection('sos_alerts').where('status', '==', 'RESOLVED').limit(20).get(),
    db.collection('order_reports').where('status', '==', 'resolved').limit(20).get(),
    db.collection('support_tickets').where('status', '==', 'closed').limit(20).get()
  ]);

  const reporters = await reportersFor([...ticketOpenSnap.docs, ...ticketDoneSnap.docs]);
  const mapTicket = (doc) => mapSupportTicket(doc, reporters.get((doc.data() || {}).uid));

  const open = [
    ...sosOpenSnap.docs.map(mapSos),
    ...reportOpenSnap.docs.map(mapReport),
    ...ticketOpenSnap.docs.map(mapTicket)
  ];
  // SOS terbuka selalu di atas, lalu terbaru.
  open.sort((a, b) => {
    const aw = a.source === 'sos' ? 0 : 1;
    const bw = b.source === 'sos' ? 0 : 1;
    if (aw !== bw) return aw - bw;
    return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  });
  const resolved = sortByNewest([
    ...sosDoneSnap.docs.map(mapSos),
    ...reportDoneSnap.docs.map(mapReport),
    ...ticketDoneSnap.docs.map(mapTicket)
  ]);
  return sendSuccess(res, {
    open: open.slice(0, limit),
    resolved,
    counts: {
      sosOpen: sosOpenSnap.size,
      reportsOpen: reportOpenSnap.size,
      ticketsOpen: ticketOpenSnap.size
    },
    generatedAt: new Date().toISOString()
  });
}

async function handlePost(req, res, authCtx) {
  const body = req.body || {};
  const source = sanitizeText(body.source || '', 30);
  const id = sanitizeText(body.id || body.ticketId || '', 80);
  const action = sanitizeText(body.action || '', 30);
  const reason = parseReason(body);
  const message = scrubText(body.message || body.reply || '', 500);

  if (!SOURCES[source] || !id) {
    return sendError(res, 'Sumber dan ID tiket wajib diisi.', 400, 'BAD_REQUEST');
  }
  if (!['mark_handled', 'reply', 'close'].includes(action)) {
    return sendError(res, 'Aksi tidak dikenali atau khusus Super Admin.', 400, 'UNKNOWN_ACTION');
  }
  if (!reason) {
    return sendError(res, 'Alasan wajib diisi (minimal 3 huruf) dan akan tercatat.', 400, 'REASON_REQUIRED');
  }
  if (action === 'reply' && message.length < 3) {
    return sendError(res, 'Isi balasan wajib diisi jelas.', 400, 'MESSAGE_REQUIRED');
  }

  const cfg = SOURCES[source];
  const ref = db.collection(cfg.collection).doc(id);
  const logRef = db.collection('activity_logs').doc();
  const nowIso = new Date().toISOString();

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw codedError('NOT_FOUND', 'Tiket tidak ditemukan.', 404);
    const current = snap.data() || {};
    const status = current.status || cfg.defaultStatus;
    if (!cfg.openStatuses.includes(status)) {
      throw codedError('ALREADY_CLOSED', 'Tiket ini sudah ditutup sebelumnya.');
    }

    const patch = {
      opsNote: reason,
      handledBy: authCtx.uid,
      handledAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    };
    let nextStatus = status;
    let logAction;
    let summary;

    if (action === 'mark_handled') {
      nextStatus = cfg.handledStatus;
      patch.status = nextStatus;
      logAction = source === 'sos' ? 'ops_sos_handled' : 'ops_ticket_handled';
      summary = `Menandai ${source === 'sos' ? 'SOS' : 'tiket'} ${id} ditangani. Alasan: ${reason}`;
    } else if (action === 'reply') {
      nextStatus = cfg.handledStatus;
      patch.status = nextStatus;
      patch.adminReply = message;
      patch.repliedBy = authCtx.uid;
      patch.repliedAt = FieldValue.serverTimestamp();
      const prev = Array.isArray(current.replies) ? current.replies : [];
      patch.replies = prev.concat([{
        byRole: authCtx.user.role || 'admin_ops',
        message,
        at: nowIso
      }]).slice(-20);
      logAction = 'ops_ticket_replied';
      summary = `Membalas tiket ${source} ${id}. Alasan: ${reason}`;
    } else {
      nextStatus = cfg.closedStatus;
      patch.status = nextStatus;
      patch.closeReason = reason;
      patch.closedBy = authCtx.uid;
      patch.closedAt = FieldValue.serverTimestamp();
      logAction = source === 'sos' ? 'ops_sos_closed' : 'ops_ticket_closed';
      summary = `Menutup ${source === 'sos' ? 'SOS' : 'tiket'} ${id}. Alasan: ${reason}`;
    }

    tx.update(ref, patch);
    tx.set(logRef, activityDoc(authCtx, logAction, summary,
      source === 'sos' ? 'sos' : 'support_ticket', id,
      { source, fromStatus: status, toStatus: nextStatus }));
    return { id, source, action, status: nextStatus };
  });

  return sendSuccess(res, result,
    action === 'reply' ? 'Balasan terkirim ke tiket.'
      : action === 'close' ? 'Tiket ditutup dan alasannya tercatat.'
        : 'Tiket ditandai sedang ditangani.');
}

module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) return methodNotAllowed(res, ['GET', 'POST']);
  const authCtx = await requireOps(req, res, { write: req.method === 'POST' });
  if (!authCtx) return;

  try {
    if (req.method === 'GET') return await handleGet(req, res);
    return await handlePost(req, res, authCtx);
  } catch (err) {
    if (err && err.code && err.statusCode) {
      return sendError(res, err.message, err.statusCode, err.code);
    }
    return fail(res, err, '[OPS_TICKETS_ERROR]');
  }
};
