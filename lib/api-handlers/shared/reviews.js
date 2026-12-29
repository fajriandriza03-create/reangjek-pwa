const { db } = require('../_lib/firebaseAdmin');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');

/**
 * GET /api/shared/reviews?service=reangjastip — ulasan asli dari order
 * selesai yang dinilai pembeli. Publik: hanya nama depan, bintang, dan
 * teks ulasan. Tanpa nomor HP/alamat/bukti bayar.
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  if (!checkRateLimit(req, res, { prefix: 'shared_reviews', maxRequests: 60, windowMs: 60000 })) return;
  try {
    const params = typeof req.url === 'string' && req.url.includes('?')
      ? new URLSearchParams(req.url.split('?')[1]) : null;
    const service = sanitizeText((req.query && req.query.service) || (params && params.get('service')) || '', 30).toLowerCase();
    const snap = await db.collection('orders').where('status', '==', 'completed').limit(200).get();
    const reviews = [];
    snap.forEach((doc) => {
      const o = doc.data() || {};
      if (o.customerRating == null || !o.customerReview) return;
      const svc = String(o.serviceType || o.service || '').toLowerCase();
      if (service && !svc.includes(service.replace('reang', ''))) return;
      const first = sanitizeText(String(o.customerName || 'Pelanggan').split(' ')[0], 30);
      reviews.push({
        name: (/^(?:\+?62|0)8\d{6,}$/.test(first.replace(/[\s.\-]/g, '')) ? 'Pelanggan' : first) || 'Pelanggan',
        rating: Math.max(1, Math.min(5, Number(o.customerRating))),
        review: sanitizeText(o.customerReview, 300).replace(/(?:\+?62[\s.\-]?|0)8(?:[\s.\-]?\d){7,12}/g, '[disaring]'),
        serviceType: sanitizeText(svc, 30)
      });
    });
    const avg = reviews.length
      ? Math.round((reviews.reduce((a, r) => a + r.rating, 0) / reviews.length) * 10) / 10 : null;
    return sendSuccess(res, { reviews: reviews.slice(0, 20), averageRating: avg, count: reviews.length });
  } catch (err) {
    console.error('[shared/reviews]', err && err.message);
    return sendError(res, 'Ulasan gagal dimuat.', 500, 'REVIEWS_ERROR');
  }
};
