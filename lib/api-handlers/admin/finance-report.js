const { db } = require('../_lib/firebaseAdmin');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { requireSuperAdmin, fail } = require('./_shared');
const { canonicalStatusOf } = require('../shared/order-status');

/**
 * GET /api/admin/finance-report?date=YYYY-MM-DD — Laporan keuangan harian
 * (Super Admin v2 Tahap A), zona waktu Asia/Jakarta.
 *
 * Dasar hitungan dari data nyata:
 * - Order selesai hari itu: query completedAt dalam rentang hari
 *   (satu field saja, tanpa composite index), maks 500 dokumen.
 *   Pendapatan kotor = totalAmount; komisi platform dibaca HANYA
 *   dari appCommissionAmount (ditulis saat order selesai). Order
 *   lama tanpa field itu dihitung estimasi 15% dan ditandai
 *   commissionEstimatedCount agar tidak dianggap angka pasti.
 * - Pencairan diproses hari itu: withdrawals (driver/resto/lapak)
 *   dan driver_cashouts (driver) menurut processedAt rentang hari,
 *   status disaring di memori.
 * - Pengajuan pencairan driver hari itu: driver_cashouts createdAt
 *   rentang hari.
 * - Order dibuat hari itu: count() createdAt rentang hari.
 */
const MAX_DOCS = 500;

function jakartaDayRange(dateStr) {
  let y, m, d;
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    [y, m, d] = dateStr.split('-').map(Number);
  } else {
    const jakarta = new Date(Date.now() + 7 * 60 * 60 * 1000);
    y = jakarta.getUTCFullYear(); m = jakarta.getUTCMonth() + 1; d = jakarta.getUTCDate();
  }
  const startUtcMs = Date.UTC(y, m - 1, d) - 7 * 60 * 60 * 1000;
  const label = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return { start: new Date(startUtcMs), end: new Date(startUtcMs + 24 * 60 * 60 * 1000), label };
}

function commissionOf(order) {
  if (order.appCommissionAmount != null &&
      Number.isFinite(Number(order.appCommissionAmount))) {
    return { amount: Number(order.appCommissionAmount), estimated: false };
  }
  return { amount: Math.round(Number(order.totalAmount || 0) * 0.15), estimated: true };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    const dateParam = sanitizeText(req.query?.date || '', 10);
    if (dateParam && !/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
      return sendError(res, 'Format tanggal harus YYYY-MM-DD.', 400, 'INVALID_DATE');
    }
    const { start, end, label } = jakartaDayRange(dateParam);

    const [completedSnap, withdrawalsSnap, cashoutsSnap,
      cashoutsProcessedSnap, createdCountSnap] = await Promise.all([
      db.collection('orders').where('completedAt', '>=', start).where('completedAt', '<', end).limit(MAX_DOCS).get(),
      db.collection('withdrawals').where('processedAt', '>=', start).where('processedAt', '<', end).limit(MAX_DOCS).get(),
      db.collection('driver_cashouts').where('createdAt', '>=', start).where('createdAt', '<', end).limit(MAX_DOCS).get(),
      db.collection('driver_cashouts').where('processedAt', '>=', start).where('processedAt', '<', end).limit(MAX_DOCS).get(),
      db.collection('orders').where('createdAt', '>=', start).where('createdAt', '<', end).count().get()
    ]);

    const totals = {
      ordersCompleted: 0,
      grossAmount: 0,
      deliveryFee: 0,
      itemsSubtotal: 0,
      discountAmount: 0,
      commission: 0,
      commissionEstimatedCount: 0,
      driverNet: 0,
      cashAmount: 0,
      qrisAmount: 0,
      otherPaymentAmount: 0
    };
    const byService = {};

    completedSnap.docs.forEach((doc) => {
      const o = doc.data() || {};
      if (canonicalStatusOf(o) !== 'completed') return;
      const gross = Number(o.totalAmount || o.finalGrandTotal || 0);
      const comm = commissionOf(o);
      const net = Number.isFinite(Number(o.driverNetEarning)) && o.driverNetEarning != null
        ? Number(o.driverNetEarning)
        : Math.max(0, gross - comm.amount);
      totals.ordersCompleted += 1;
      totals.grossAmount += gross;
      totals.deliveryFee += Number(o.deliveryFee || 0);
      totals.itemsSubtotal += Number(o.itemsSubtotal || 0);
      totals.discountAmount += Number(o.discountAmount || 0);
      totals.commission += comm.amount;
      if (comm.estimated) totals.commissionEstimatedCount += 1;
      totals.driverNet += net;
      const method = String(o.paymentMethod || '').toLowerCase();
      if (method === 'cash') totals.cashAmount += gross;
      else if (method === 'qris') totals.qrisAmount += gross;
      else totals.otherPaymentAmount += gross;

      const svc = o.serviceType || 'lainnya';
      if (!byService[svc]) {
        byService[svc] = { serviceType: svc, serviceName: o.serviceName || svc, orders: 0, grossAmount: 0, commission: 0 };
      }
      byService[svc].orders += 1;
      byService[svc].grossAmount += gross;
      byService[svc].commission += comm.amount;
    });

    let cashoutApprovedCount = 0;
    let cashoutApprovedAmount = 0;
    let cashoutRejectedCount = 0;
    withdrawalsSnap.docs.forEach((doc) => {
      const w = doc.data() || {};
      if (w.status === 'APPROVED') {
        cashoutApprovedCount += 1;
        cashoutApprovedAmount += Number(w.amount || 0);
      } else if (w.status === 'REJECTED') {
        cashoutRejectedCount += 1;
      }
    });

    cashoutsProcessedSnap.docs.forEach((doc) => {
      const c = doc.data() || {};
      if (c.status === 'approved') {
        cashoutApprovedCount += 1;
        cashoutApprovedAmount += Number(c.amount || 0);
      } else if (c.status === 'rejected') {
        cashoutRejectedCount += 1;
      }
    });

    let cashoutRequestedCount = 0;
    let cashoutRequestedAmount = 0;
    cashoutsSnap.docs.forEach((doc) => {
      const c = doc.data() || {};
      cashoutRequestedCount += 1;
      cashoutRequestedAmount += Number(c.amount || 0);
    });

    return sendSuccess(res, {
      date: label,
      timezone: 'Asia/Jakarta',
      ordersCreated: createdCountSnap.data().count || 0,
      ...totals,
      byService: Object.values(byService).sort((a, b) => b.grossAmount - a.grossAmount),
      cashoutApprovedCount,
      cashoutApprovedAmount,
      cashoutRejectedCount,
      cashoutRequestedCount,
      cashoutRequestedAmount,
      truncated: completedSnap.size >= MAX_DOCS,
      generatedAt: new Date().toISOString()
    });
  } catch (err) {
    return fail(res, err, '[ADMIN_FINANCE_REPORT_ERROR]');
  }
};
