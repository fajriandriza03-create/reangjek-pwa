const Busboy = require('busboy');
const { db, storage, FieldValue } = require('../_lib/firebaseAdmin');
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

const SETTINGS_DOC = () => db.collection('system_settings').doc('master');

async function recordAudit(actorUid, action, target, ip) {
  await db.collection('audit_logs').add({
    actorUid,
    action,
    target,
    ip,
    timestamp: FieldValue.serverTimestamp()
  });
}

function parseMultipart(req) {
  return new Promise((resolve, reject) => {
    const busboy = Busboy({
      headers: req.headers,
      limits: { fileSize: 2 * 1024 * 1024, files: 1 }
    });

    const fields = {};
    let fileData = null;

    busboy.on('field', (name, val) => {
      fields[name] = val;
    });

    busboy.on('file', (name, file, info) => {
      const { filename, mimeType } = info;
      const chunks = [];
      let truncated = false;

      file.on('limit', () => {
        truncated = true;
      });

      file.on('data', (chunk) => chunks.push(chunk));
      file.on('end', () => {
        if (!truncated && chunks.length > 0) {
          fileData = {
            filename,
            mimeType,
            buffer: Buffer.concat(chunks)
          };
        }
      });
    });

    busboy.on('finish', () => resolve({ fields, fileData }));
    busboy.on('error', reject);
    req.pipe(busboy);
  });
}

/**
 * Konfigurasi Master Pembayaran ReangJek (QRIS Resmi, Daftar Rekening Bank TF, & Validasi Master)
 * GET  /api/super-admin/payment-master -> Ambil pengaturan QRIS & Bank TF
 * POST /api/super-admin/payment-master -> Simpan/Upload QRIS atau Kelola Rekening Bank TF
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'sa_payment', maxRequests: 40, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  const ip = getClientIp(req);

  if (req.method === 'GET') {
    const snap = await SETTINGS_DOC().get();
    const data = snap.exists ? snap.data() : {};

    return sendSuccess(res, {
      qrisImageUrl: data.qrisImageUrl || '',
      qrisMerchantName: data.qrisMerchantName || 'REANGJEK INDRAMAYU',
      qrisNmid: data.qrisNmid || '',
      bankAccounts: Array.isArray(data.bankAccounts) ? data.bankAccounts : []
    });
  }

  if (req.method === 'POST') {
    const contentType = req.headers['content-type'] || '';

    // Mode Upload Gambar QRIS (multipart/form-data)
    if (contentType.includes('multipart/form-data')) {
      try {
        const { fields, fileData } = await parseMultipart(req);
        const qrisMerchantName = sanitizeText(fields.qrisMerchantName || 'REANGJEK INDRAMAYU', 80);
        const qrisNmid = sanitizeText(fields.qrisNmid || '', 60);

        const updates = {
          qrisMerchantName,
          qrisNmid,
          updatedBy: authCtx.uid,
          updatedAt: FieldValue.serverTimestamp()
        };

        if (fileData) {
          const allowedMimes = ['image/jpeg', 'image/png', 'image/webp'];
          if (!allowedMimes.includes(fileData.mimeType)) {
            return sendError(res, 'Format gambar QRIS harus JPG, PNG, atau WEBP (maks 2MB).', 400, 'INVALID_IMAGE');
          }

          const ext = fileData.mimeType === 'image/png' ? 'png' : fileData.mimeType === 'image/webp' ? 'webp' : 'jpg';
          const objectPath = `master/qris_official_${Date.now()}.${ext}`;
          const bucket = storage.bucket();
          const fileRef = bucket.file(objectPath);

          await fileRef.save(fileData.buffer, {
            metadata: { contentType: fileData.mimeType }
          });
          await fileRef.makePublic();

          updates.qrisImageUrl = `https://storage.googleapis.com/${bucket.name}/${objectPath}`;
        }

        await SETTINGS_DOC().set(updates, { merge: true });
        await recordAudit(authCtx.uid, 'UPDATE_MASTER_QRIS', qrisMerchantName, ip);

        const fresh = await SETTINGS_DOC().get();
        return sendSuccess(res, fresh.data(), 'Konfigurasi QRIS resmi ReangJek berhasil diperbarui.');
      } catch (err) {
        return sendError(res, err.message || 'Gagal mengunggah gambar QRIS.', 400, 'UPLOAD_QRIS_ERROR');
      }
    }

    // Mode JSON: Tambah / Hapus / Toggle Rekening Bank Transfer (TF)
    const body = req.body || {};
    const action = body.action;

    const snap = await SETTINGS_DOC().get();
    const current = snap.exists ? snap.data() : {};
    let bankAccounts = Array.isArray(current.bankAccounts) ? [...current.bankAccounts] : [];

    if (action === 'ADD_BANK') {
      const bankName = sanitizeText(body.bankName || '', 40).toUpperCase();
      const accountNumber = String(body.accountNumber || '').replace(/\D/g, '').slice(0, 30);
      const accountHolder = sanitizeText(body.accountHolder || '', 80);

      if (!bankName || accountNumber.length < 6 || !accountHolder) {
        return sendError(res, 'Nama Bank, Nomor Rekening (min 6 digit), dan Atas Nama wajib diisi.', 400, 'INVALID_BANK');
      }

      const newBank = {
        id: `bank_${Date.now()}`,
        bankName,
        accountNumber,
        accountHolder,
        isActive: true
      };

      bankAccounts.push(newBank);
      await SETTINGS_DOC().set(
        {
          bankAccounts,
          updatedBy: authCtx.uid,
          updatedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      );
      await recordAudit(authCtx.uid, 'ADD_BANK_TF', `${bankName} - ${accountNumber}`, ip);
      return sendSuccess(res, { bankAccounts }, 'Rekening Bank TF berhasil ditambahkan.');
    }

    if (action === 'TOGGLE_BANK') {
      const bankId = sanitizeText(body.bankId || '', 60);
      bankAccounts = bankAccounts.map((b) => (b.id === bankId ? { ...b, isActive: !b.isActive } : b));
      await SETTINGS_DOC().set(
        {
          bankAccounts,
          updatedBy: authCtx.uid,
          updatedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      );
      await recordAudit(authCtx.uid, 'TOGGLE_BANK_TF', bankId, ip);
      return sendSuccess(res, { bankAccounts }, 'Status rekening bank berhasil diubah.');
    }

    if (action === 'DELETE_BANK') {
      const bankId = sanitizeText(body.bankId || '', 60);
      bankAccounts = bankAccounts.filter((b) => b.id !== bankId);
      await SETTINGS_DOC().set(
        {
          bankAccounts,
          updatedBy: authCtx.uid,
          updatedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      );
      await recordAudit(authCtx.uid, 'DELETE_BANK_TF', bankId, ip);
      return sendSuccess(res, { bankAccounts }, 'Rekening bank berhasil dihapus.');
    }

    return sendError(res, 'Aksi konfigurasi pembayaran tidak dikenali.', 400, 'INVALID_ACTION');
  }
};
