const Busboy = require('busboy');
const { db, storage, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText
} = require('../_lib/responseHelper');

function parseUpload(req) {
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
      const { mimeType } = info;
      const chunks = [];
      let tooLarge = false;

      file.on('limit', () => {
        tooLarge = true;
      });
      file.on('data', (chunk) => chunks.push(chunk));
      file.on('end', () => {
        if (tooLarge) {
          reject(new Error('Ukuran file bukti pembayaran maksimal 2MB.'));
          return;
        }
        if (chunks.length > 0) {
          fileData = { mimeType, buffer: Buffer.concat(chunks) };
        }
      });
    });

    busboy.on('finish', () => resolve({ fields, fileData }));
    busboy.on('error', reject);
    req.pipe(busboy);
  });
}

/**
 * Unggah Bukti Pembayaran Transfer Bank (TF) / QRIS oleh Customer
 * POST /api/customer/payment-proof (multipart/form-data: orderId, proofImage)
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return methodNotAllowed(res, ['POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['customer', 'super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'cust_payproof', maxRequests: 20, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  try {
    const { fields, fileData } = await parseUpload(req);
    const orderId = sanitizeText(fields.orderId || '', 80);

    if (!orderId) {
      return sendError(res, 'Order ID wajib disertakan.', 400, 'MISSING_ORDER_ID');
    }

    if (!fileData) {
      return sendError(res, 'Silakan pilih foto bukti transfer TF atau QRIS terlebih dahulu.', 400, 'MISSING_FILE');
    }

    const allowedMimes = ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowedMimes.includes(fileData.mimeType)) {
      return sendError(res, 'Format gambar harus JPG, PNG, atau WEBP.', 400, 'INVALID_MIME');
    }

    const orderRef = db.collection('orders').doc(orderId);
    const orderSnap = await orderRef.get();
    if (!orderSnap.exists) {
      return sendError(res, 'Pesanan tidak ditemukan.', 404, 'ORDER_NOT_FOUND');
    }

    const order = orderSnap.data();
    if (order.customerUid !== authCtx.uid && authCtx.user.role !== 'super_admin') {
      return sendError(res, 'Akses ditolak untuk mengunggah bukti pada pesanan ini.', 403, 'FORBIDDEN_ORDER');
    }

    const ext = fileData.mimeType === 'image/png' ? 'png' : fileData.mimeType === 'image/webp' ? 'webp' : 'jpg';
    const objectPath = `payment_proofs/${orderId}_${Date.now()}.${ext}`;
    const bucket = storage.bucket();
    const fileRef = bucket.file(objectPath);

    await fileRef.save(fileData.buffer, {
      metadata: { contentType: fileData.mimeType }
    });
    await fileRef.makePublic();

    const publicUrl = `https://storage.googleapis.com/${bucket.name}/${objectPath}`;

    await orderRef.update({
      paymentProofUrl: publicUrl,
      paymentStatus: 'PENDING_VERIFY',
      paymentUploadedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });

    return sendSuccess(
      res,
      { orderId, paymentProofUrl: publicUrl, paymentStatus: 'PENDING_VERIFY' },
      'Bukti pembayaran berhasil diunggah! Menunggu validasi Admin Operasional.'
    );
  } catch (err) {
    return sendError(res, err.message || 'Gagal mengunggah bukti pembayaran.', 400, 'UPLOAD_FAILED');
  }
};
