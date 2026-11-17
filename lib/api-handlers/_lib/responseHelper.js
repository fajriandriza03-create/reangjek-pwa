/**
 * Standardisasi JSON Response, Sanitasi Input, & Audit Logger ReangJek
 */

function sendSuccess(res, data = {}, message = 'Berhasil', statusCode = 200) {
  return res.status(statusCode).json({
    ok: true,
    message,
    data,
    timestamp: new Date().toISOString()
  });
}

function sendError(res, message = 'Terjadi kesalahan pada server', statusCode = 400, code = 'BAD_REQUEST', details = null) {
  const payload = {
    ok: false,
    code,
    message,
    timestamp: new Date().toISOString()
  };
  if (details) {
    payload.details = details;
  }
  return res.status(statusCode).json(payload);
}

function methodNotAllowed(res, allowedMethods = ['GET', 'POST']) {
  res.setHeader('Allow', allowedMethods.join(', '));
  return sendError(
    res,
    `Metode HTTP tidak diizinkan. Gunakan: ${allowedMethods.join(', ')}`,
    405,
    'METHOD_NOT_ALLOWED'
  );
}

/**
 * Sanitasi string untuk mencegah injeksi HTML/XSS sederhana
 */
function sanitizeText(input, maxLength = 500) {
  if (typeof input !== 'string') return '';
  return input
    .replace(/[<>"'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

/**
 * Validasi angka aman
 */
function sanitizeNumber(input, defaultVal = 0, min = -Infinity, max = Infinity) {
  const num = Number(input);
  if (!Number.isFinite(num)) return defaultVal;
  return Math.min(Math.max(num, min), max);
}

/**
 * Penyamaran nomor telepon (Privacy Masking)
 * Contoh: 081234567890 -> 0812****7890
 */
function maskPhone(phone) {
  if (!phone || typeof phone !== 'string') return '-';
  const clean = phone.replace(/\D/g, '');
  if (clean.length < 7) return '****';
  return `${clean.slice(0, 4)}****${clean.slice(-4)}`;
}

/**
 * Ambil alamat IP klien dari header Vercel
 */
function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

module.exports = {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText,
  sanitizeNumber,
  maskPhone,
  getClientIp
};
