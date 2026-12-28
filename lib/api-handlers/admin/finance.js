const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { requireSuperAdmin, writeAdminLog, tsToIso, fail } = require('./_shared');

/**
 * GET  /api/admin/finance — cashout driver PENDING + bukti pembayaran menunggu verifikasi.
 * POST /api/admin/finance { withdrawalId, action: 'approve_cashout' | 'reject_cashout' }
 *
 * Alur saldo dari driver/wallet-cashout: saldo cashBalance SUDAH dipotong saat
 * pengajuan dibuat. Jadi:
 * - approve: hanya tandai APPROVED (transfer manual dilakukan admin di luar sistem).
 * - reject: kembalikan saldo ke driver_profiles.cashBalance.
 * Keduanya lewat transaksi dan hanya dari status PENDING, anti dobel proses.
 * Antrean juga memuat driver_cashouts (jalur driver/orders request_cashout,
 * status 'pending', saldo users.walletBalance sudah dipotong): approve
 * menandai approved, reject mengembalikan ke users.walletBalance.
 * Tolak pencairan resto/lapak mengembalikan ke saldo resto_profiles,
 * BUKAN ke dompet driver.
 */
module.exports = async function handler(req, res) {
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    if (req.method === 'GET') {
      const [wdSnap, proofSnap, dcSnap] = await Promise.all([
        db.collection('withdrawals').where('status', '==', 'PENDING').limit(30).get(),
        db.collection('orders').where('paymentStatus', '==', 'proof_uploaded').limit(10).get(),
        db.collection('driver_cashouts').where('status', '==', 'pending').limit(30).get()
      ]);

      const withdrawals = wdSnap.docs.map((doc) => {
        const d = doc.data() || {};
        const bank = d.bankInfo || {};
        return {
          id: doc.id,
          uid: d.uid || '',
          role: d.role || 'driver',
          amount: Number(d.amount || 0),
          bankName: bank.bankName || '',
          accountNumber: bank.accountNumber || '',
          accountHolder: bank.accountHolder || '',
          status: d.status || '',
          createdAt: tsToIso(d.createdAt)
        };
      });
      dcSnap.docs.forEach((doc) => {
        const d = doc.data() || {};
        withdrawals.push({
          id: doc.id, source: 'driver_cashouts',
          uid: d.driverId || '', role: 'driver',
          amount: Number(d.amount || 0),
          bankName: d.bankName || '',
          accountNumber: d.bankAccountNumber || '',
          accountHolder: d.bankAccountName || d.driverName || '',
          status: 'PENDING', createdAt: tsToIso(d.createdAt)
        });
      });
      withdrawals.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));

      const paymentProofs = proofSnap.docs.map((doc) => {
        const d = doc.data() || {};
        return {
          orderId: doc.id,
          orderCode: d.orderCode || '',
          customerName: d.customerName || '',
          totalAmount: Number(d.totalAmount || d.finalGrandTotal || 0),
          paymentMethod: d.paymentMethod || '',
          paymentProofUrl: typeof d.paymentProofUrl === 'string' && d.paymentProofUrl.startsWith('data:image/')
            ? d.paymentProofUrl
            : null,
          createdAt: tsToIso(d.createdAt)
        };
      }).sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));

      return sendSuccess(res, { withdrawals, paymentProofs });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      const withdrawalId = sanitizeText(body.withdrawalId || '', 80);
      const action = sanitizeText(body.action || '', 40);
      if (!withdrawalId) return sendError(res, 'ID cashout wajib diisi.', 400, 'BAD_REQUEST');
      if (!['approve_cashout', 'reject_cashout'].includes(action)) {
        return sendError(res, 'Aksi tidak dikenali.', 400, 'UNKNOWN_ACTION');
      }

      if (body.source === 'driver_cashouts') {
        const dcRef = db.collection('driver_cashouts').doc(withdrawalId);
        let dcResult;
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(dcRef);
          if (!snap.exists) { const e = new Error('NOT_FOUND'); e.code = 'NOT_FOUND'; throw e; }
          const dc = snap.data() || {};
          if (dc.status !== 'pending') { const e = new Error('NOT_PENDING'); e.code = 'NOT_PENDING'; throw e; }
          const amount = Number(dc.amount || 0);
          tx.update(dcRef, {
            status: action === 'approve_cashout' ? 'approved' : 'rejected',
            processedBy: authCtx.uid, processedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          });
          if (action === 'reject_cashout' && dc.driverId && amount > 0) {
            tx.update(db.collection('users').doc(String(dc.driverId)), {
              walletBalance: FieldValue.increment(amount),
              updatedAt: FieldValue.serverTimestamp()
            });
          }
          dcResult = { withdrawalId, amount, uid: dc.driverId || '', status: action === 'approve_cashout' ? 'APPROVED' : 'REJECTED' };
        });
        await writeAdminLog(authCtx, action, 'driver_cashout', withdrawalId,
          `${action === 'approve_cashout' ? 'Setujui' : 'Tolak + kembalikan saldo'} pencairan driver Rp ${dcResult.amount.toLocaleString('id-ID')} (driver ${dcResult.uid})`);
        return sendSuccess(res, dcResult, 'Pencairan driver berhasil diproses.');
      }

      const wdRef = db.collection('withdrawals').doc(withdrawalId);
      let result;
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(wdRef);
        if (!snap.exists) {
          const err = new Error('NOT_FOUND');
          err.code = 'NOT_FOUND';
          throw err;
        }
        const wd = snap.data() || {};
        if (wd.status !== 'PENDING') {
          const err = new Error('NOT_PENDING');
          err.code = 'NOT_PENDING';
          throw err;
        }
        const amount = Number(wd.amount || 0);
        if (action === 'approve_cashout') {
          tx.update(wdRef, {
            status: 'APPROVED',
            processedBy: authCtx.uid,
            processedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          });
        } else {
          tx.update(wdRef, {
            status: 'REJECTED',
            processedBy: authCtx.uid,
            processedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          });
          if (amount > 0 && (wd.role === 'resto' || wd.role === 'lapak_umkm') && wd.restoId) {
            tx.update(db.collection('resto_profiles').doc(String(wd.restoId)), {
              balance: FieldValue.increment(amount),
              updatedAt: FieldValue.serverTimestamp()
            });
          } else if (wd.uid && amount > 0) {
            const drvRef = db.collection('driver_profiles').doc(String(wd.uid));
            tx.set(drvRef, {
              cashBalance: FieldValue.increment(amount),
              updatedAt: FieldValue.serverTimestamp()
            }, { merge: true });
          }
        }
        result = { withdrawalId, amount, uid: wd.uid || '', status: action === 'approve_cashout' ? 'APPROVED' : 'REJECTED' };
      });

      await writeAdminLog(
        authCtx,
        action,
        'withdrawal',
        withdrawalId,
        `${action === 'approve_cashout' ? 'Setujui' : 'Tolak + kembalikan saldo'} cashout Rp ${result.amount.toLocaleString('id-ID')} (driver ${result.uid})`
      );
      return sendSuccess(res, result, 'Cashout berhasil diproses.');
    }

    return methodNotAllowed(res, ['GET', 'POST']);
  } catch (err) {
    if (err && err.code === 'NOT_FOUND') return sendError(res, 'Pengajuan cashout tidak ditemukan.', 404, 'NOT_FOUND');
    if (err && err.code === 'NOT_PENDING') return sendError(res, 'Cashout ini sudah diproses sebelumnya.', 400, 'NOT_PENDING');
    return fail(res, err, '[ADMIN_FINANCE_ERROR]');
  }
};
