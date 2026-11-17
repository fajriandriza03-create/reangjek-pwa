const { getClientIp, sendError } = require('./responseHelper');

/**
 * Rate Limiter In-Memory per Serverless Container untuk mencegah spam & abuse
 */
const buckets = new Map();

function cleanupExpired(now) {
  if (buckets.size > 5000) {
    for (const [key, entry] of buckets.entries()) {
      if (entry.resetAt <= now) {
        buckets.delete(key);
      }
    }
  }
}

/**
 * Memeriksa batas request per key (UID atau IP)
 * @param {object} req - Request HTTP
 * @param {object} res - Response HTTP
 * @param {object} opts - { prefix: string, maxRequests: number, windowMs: number, uid?: string }
 * @returns {boolean} true jika diizinkan, false jika sudah membalas 429
 */
function checkRateLimit(req, res, opts = {}) {
  const {
    prefix = 'global',
    maxRequests = 30,
    windowMs = 60 * 1000,
    uid = null
  } = opts;

  const now = Date.now();
  cleanupExpired(now);

  const identifier = uid ? `uid:${uid}` : `ip:${getClientIp(req)}`;
  const key = `${prefix}:${identifier}`;

  let record = buckets.get(key);
  if (!record || record.resetAt <= now) {
    record = {
      count: 1,
      resetAt: now + windowMs
    };
    buckets.set(key, record);
    return true;
  }

  record.count += 1;
  if (record.count > maxRequests) {
    const retryAfterSec = Math.ceil((record.resetAt - now) / 1000);
    res.setHeader('Retry-After', String(retryAfterSec));
    sendError(
      res,
      `Terlalu banyak permintaan. Silakan coba lagi dalam ${retryAfterSec} detik.`,
      429,
      'RATE_LIMIT_EXCEEDED'
    );
    return false;
  }

  return true;
}

module.exports = {
  checkRateLimit
};
