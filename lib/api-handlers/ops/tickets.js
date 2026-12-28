const { sendSuccess, methodNotAllowed } = require('../_lib/responseHelper');
const {
  db, requireOps, fail, parseLimit, sanitizeText, scrubText, cleanName,
  maskPhone, tsToIso, sortByNewest
} = require('./_shared');

/**
 * GET /api/ops/tickets?limit=50
 * Tiket/komplain + SOS untuk Admin Operasional, baca-saja.
 * Sumber: sos_alerts (tombol darurat) dan order_reports (komplain order).
 * Nomor HP tersamar; isi pesan dibersihkan dari nomor/nominal.
 * Titik SOS dikirim karena pelapor meminta bantuan darurat.
 * Menutup/membalas tiket belum dibuka di sini (butuh keputusan Yuti),
 * penanganan status tetap lewat Super Admin.
 */
function mapSos(doc) {
  const d = doc.data() || {};
  return {
    id: doc.id,
    source: 'sos',
    reporterName: cleanName(d.reporterName),
    reporterRole: sanitizeText(d.role || '', 30),
    phoneMasked: maskPhone(d.phone || ''),
    orderId: sanitizeText(d.orderId || '', 80),
    orderCode: '',
    message: scrubText(d.message || '', 300),
    status: sanitizeText(d.status || 'OPEN', 30),
    lat: Number.isFinite(Number(d.lat)) ? Number(d.lat) : null,
    lng: Number.isFinite(Number(d.lng)) ? Number(d.lng) : null,
    createdAt: tsToIso(d.createdAt)
  };
}

function mapReport(doc) {
  const d = doc.data() || {};
  return {
    id: doc.id,
    source: 'order_report',
    reporterName: cleanName(d.reporterName || d.customerName || d.name),
    reporterRole: sanitizeText(d.reporterRole || d.role || '', 30),
    phoneMasked: maskPhone(d.reporterPhone || d.customerPhone || d.phone || ''),
    orderId: sanitizeText(d.orderId || '', 80),
    orderCode: sanitizeText(d.orderCode || '', 30),
    message: scrubText(d.message || d.description || d.reason || d.complaint || '', 300),
    status: sanitizeText(d.status || 'open', 30),
    lat: null,
    lng: null,
    createdAt: tsToIso(d.createdAt)
  };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const authCtx = await requireOps(req, res);
  if (!authCtx) return;

  try {
    const limit = parseLimit((req.query || {}).limit, 50, 100);
    const [sosOpenSnap, reportOpenSnap, sosDoneSnap, reportDoneSnap] = await Promise.all([
      db.collection('sos_alerts').where('status', 'in', ['OPEN', 'IN_PROGRESS']).limit(limit).get(),
      db.collection('order_reports').where('status', 'in', ['open', 'in_progress']).limit(limit).get(),
      db.collection('sos_alerts').where('status', '==', 'RESOLVED').limit(20).get(),
      db.collection('order_reports').where('status', '==', 'resolved').limit(20).get()
    ]);
    const open = sortByNewest([
      ...sosOpenSnap.docs.map(mapSos),
      ...reportOpenSnap.docs.map(mapReport)
    ]);
    // SOS terbuka selalu di atas komplain biasa.
    open.sort((a, b) => {
      const aw = a.source === 'sos' ? 0 : 1;
      const bw = b.source === 'sos' ? 0 : 1;
      if (aw !== bw) return aw - bw;
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });
    const resolved = sortByNewest([
      ...sosDoneSnap.docs.map(mapSos),
      ...reportDoneSnap.docs.map(mapReport)
    ]);
    return sendSuccess(res, {
      open: open.slice(0, limit),
      resolved,
      counts: { sosOpen: sosOpenSnap.size, reportsOpen: reportOpenSnap.size },
      generatedAt: new Date().toISOString()
    });
  } catch (err) {
    return fail(res, err, '[OPS_TICKETS_ERROR]');
  }
};
