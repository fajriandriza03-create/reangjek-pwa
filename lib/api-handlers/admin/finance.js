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
 */
module.exports = async function handler(req, res) {
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    if (req.method === 'GET') {
      const [wdSnap, proofSnap] = await Promise.all([
        db.collection('withdrawals').where('status', '==', 'PENDING').limit(30).get(),
        db.collection('orders').where('paymentStatus', '==', 'proof_uploaded').limit(10).get()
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
      }).sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));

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
          if (wd.uid && amount > 0) {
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
