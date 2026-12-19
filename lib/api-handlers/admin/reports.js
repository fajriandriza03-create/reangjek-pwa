const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { requireSuperAdmin, writeAdminLog, tsToIso, fail } = require('./_shared');

/**
 * Komplain & laporan pengguna (Super Admin v2 Tahap A).
 *
 * Sumber data yang terbukti di kode:
 * - sos_alerts: ditulis customer/support-sos (TRIGGER_SOS), status 'OPEN'.
 * - order_reports: sudah dihitung overview v1 (status 'open') dan order
 *   punya flag hasReport, tetapi penulis koleksinya tidak ditemukan di
 *   handler yang terbaca. Karena itu field dibaca defensif (whitelist
 *   beberapa nama field yang masuk akal) dan dinyatakan apa adanya.
 *
 * GET  /api/admin/reports
 * POST /api/admin/reports { source: 'sos' | 'order_report', id,
 *                           action: 'in_progress' | 'resolve', note? }
 */

function mapSos(doc) {
  const d = doc.data() || {};
  return {
    id: doc.id,
    source: 'sos',
    reporterName: d.reporterName || '',
    role: d.role || '',
    phone: d.phone || '',
    orderId: d.orderId || '',
    orderCode: '',
    message: d.message || '',
    status: d.status || 'OPEN',
    lat: Number.isFinite(Number(d.lat)) ? Number(d.lat) : null,
    lng: Number.isFinite(Number(d.lng)) ? Number(d.lng) : null,
    adminNote: d.adminNote || '',
    createdAt: tsToIso(d.createdAt)
  };
}

function mapOrderReport(doc) {
  const d = doc.data() || {};
  return {
    id: doc.id,
    source: 'order_report',
    reporterName: d.reporterName || d.customerName || d.name || '',
    role: d.reporterRole || d.role || '',
    phone: d.reporterPhone || d.customerPhone || d.phone || '',
    orderId: d.orderId || '',
    orderCode: d.orderCode || '',
    message: d.message || d.description || d.reason || d.complaint || '',
    status: d.status || 'open',
    lat: null,
    lng: null,
    adminNote: d.adminNote || '',
    createdAt: tsToIso(d.createdAt)
  };
}

const OPEN_SOS = ['OPEN', 'IN_PROGRESS'];
const OPEN_REPORT = ['open', 'in_progress'];

module.exports = async function handler(req, res) {
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    if (req.method === 'GET') {
      const [sosSnap, reportSnap, sosDoneSnap, reportDoneSnap] = await Promise.all([
        db.collection('sos_alerts').where('status', 'in', OPEN_SOS).limit(50).get(),
        db.collection('order_reports').where('status', 'in', OPEN_REPORT).limit(50).get(),
        db.collection('sos_alerts').where('status', '==', 'RESOLVED').limit(20).get(),
        db.collection('order_reports').where('status', '==', 'resolved').limit(20).get()
      ]);
      const byNewest = (a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
      const open = [...sosSnap.docs.map(mapSos), ...reportSnap.docs.map(mapOrderReport)].sort(byNewest);
      const resolved = [...sosDoneSnap.docs.map(mapSos), ...reportDoneSnap.docs.map(mapOrderReport)].sort(byNewest);
      return sendSuccess(res, {
        open,
        resolved,
        counts: {
          sosOpen: sosSnap.size,
          reportsOpen: reportSnap.size
        }
      });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      const source = sanitizeText(body.source || '', 30);
      const id = sanitizeText(body.id || '', 80);
      const action = sanitizeText(body.action || '', 30);
      const note = sanitizeText(body.note || '', 300);
      if (!['sos', 'order_report'].includes(source) || !id) {
        return sendError(res, 'Sumber dan ID laporan wajib diisi.', 400, 'BAD_REQUEST');
      }
      if (!['in_progress', 'resolve'].includes(action)) {
        return sendError(res, 'Aksi tidak dikenali.', 400, 'UNKNOWN_ACTION');
      }

      const collection = source === 'sos' ? 'sos_alerts' : 'order_reports';
      const ref = db.collection(collection).doc(id);
      const snap = await ref.get();
      if (!snap.exists) return sendError(res, 'Laporan tidak ditemukan.', 404, 'NOT_FOUND');
      const current = snap.data() || {};
      const openStatuses = source === 'sos' ? OPEN_SOS : OPEN_REPORT;
      if (!openStatuses.includes(current.status || (source === 'sos' ? 'OPEN' : 'open'))) {
        return sendError(res, 'Laporan ini sudah ditutup sebelumnya.', 409, 'ALREADY_CLOSED');
      }

      const nextStatus = source === 'sos'
        ? (action === 'resolve' ? 'RESOLVED' : 'IN_PROGRESS')
        : (action === 'resolve' ? 'resolved' : 'in_progress');

      await ref.update({
        status: nextStatus,
        adminNote: note || current.adminNote || '',
        handledBy: authCtx.uid,
        handledAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });

      await writeAdminLog(
        authCtx,
        action === 'resolve' ? 'report_resolve' : 'report_in_progress',
        collection,
        id,
        `${action === 'resolve' ? 'Selesaikan' : 'Tandai ditangani'} ${source === 'sos' ? 'SOS' : 'laporan order'} ${id}` +
          (note ? `: ${note}` : '')
      );
      return sendSuccess(res, { id, source, status: nextStatus }, 'Laporan diperbarui.');
    }

    return methodNotAllowed(res, ['GET', 'POST']);
  } catch (err) {
    return fail(res, err, '[ADMIN_REPORTS_ERROR]');
  }
};
