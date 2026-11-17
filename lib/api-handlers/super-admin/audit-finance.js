const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText,
  getClientIp
} = require('../_lib/responseHelper');

/**
 * Laporan Keuangan Master, Persetujuan Cash Out Mitra, & Master Audit Logs
 * GET  /api/super-admin/audit-finance -> KPI omzet, antrean Cash Out, & log audit siber
 * POST /api/super-admin/audit-finance -> Approve / Reject pengajuan Cash Out mitra
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'sa_audit', maxRequests: 40, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  if (req.method === 'GET') {
    const [ordersSnap, usersSnap, wdSnap, logsSnap] = await Promise.all([
      db.collection('orders').orderBy('createdAt', 'desc').limit(200).get(),
      db.collection('users').get(),
      db.collection('withdrawals').orderBy('createdAt', 'desc').limit(50).get(),
      db.collection('audit_logs').orderBy('timestamp', 'desc').limit(60).get()
    ]);

    let grossVolume = 0;
    let platformRevenue = 0;
    let completedOrders = 0;
    let activeOrders = 0;

    ordersSnap.forEach((doc) => {
      const o = doc.data();
      if (o.orderStatus === 'COMPLETED') {
        completedOrders += 1;
        grossVolume += Number(o.totalAmount || 0);
        platformRevenue += Number(o.platformFee || 0) + Number(o.appCommission || 0);
      } else if (!['CANCELLED', 'REJECTED'].includes(o.orderStatus)) {
        activeOrders += 1;
      }
    });

    const roleCounts = { customer: 0, driver: 0, resto: 0, admin_ops: 0, super_admin: 0 };
    usersSnap.forEach((doc) => {
      const r = doc.data().role || 'customer';
      if (roleCounts[r] !== undefined) roleCounts[r] += 1;
    });

    const withdrawals = wdSnap.docs.map((d) => ({ wdId: d.id, ...d.data() }));
    const auditLogs = logsSnap.docs.map((d) => ({ logId: d.id, ...d.data() }));

    return sendSuccess(res, {
      kpi: {
        grossVolume,
        platformRevenue,
        completedOrders,
        activeOrders,
        roleCounts
      },
      withdrawals,
      auditLogs
    });
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const wdId = sanitizeText(body.wdId || '', 80);
    const decision = body.decision; // 'APPROVED' | 'REJECTED'
    const note = sanitizeText(body.note || '', 200);

    if (!wdId || !['APPROVED', 'REJECTED'].includes(decision)) {
      return sendError(res, 'ID pencairan dan keputusan (APPROVED/REJECTED) wajib diisi.', 400, 'INVALID_WD_DECISION');
    }

    const wdRef = db.collection('withdrawals').doc(wdId);
    const wdSnap = await wdRef.get();
    if (!wdSnap.exists) {
      return sendError(res, 'Data pengajuan Cash Out tidak ditemukan.', 404, 'WD_NOT_FOUND');
    }

    const wdData = wdSnap.data();
    if (wdData.status !== 'PENDING') {
      return sendError(res, 'Pengajuan Cash Out ini sudah diproses sebelumnya.', 400, 'WD_ALREADY_PROCESSED');
    }

    // Jika ditolak, kembalikan saldo ke Dompet Tunai Driver / Resto
    if (decision === 'REJECTED') {
      if (wdData.role === 'driver') {
        const drvRef = db.collection('driver_profiles').doc(wdData.uid);
        await drvRef.set(
          { cashBalance: FieldValue.increment(Number(wdData.amount || 0)) },
          { merge: true }
        );
      } else if (wdData.role === 'resto' && wdData.restoId) {
        const restoRef = db.collection('resto_profiles').doc(wdData.restoId);
        await restoRef.set(
          { balance: FieldValue.increment(Number(wdData.amount || 0)) },
          { merge: true }
        );
      }
    }

    await wdRef.update({
      status: decision,
      note,
      processedBy: authCtx.uid,
      processedAt: FieldValue.serverTimestamp()
    });

    await db.collection('audit_logs').add({
      actorUid: authCtx.uid,
      action: `CASHOUT_${decision}`,
      target: `WD #${wdId} - Rp${wdData.amount} (${wdData.uid})`,
      ip: getClientIp(req),
      timestamp: FieldValue.serverTimestamp()
    });

    return sendSuccess(res, { wdId, status: decision }, `Pengajuan Cash Out berhasil di-${decision}.`);
  }
};
