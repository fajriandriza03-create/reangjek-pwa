const { sendSuccess, methodNotAllowed } = require('../_lib/responseHelper');
const {
  db, requireOps, fail, parseLimit, sanitizeText, cleanName,
  maskPhone, maskEmail, tsToIso, sortByNewest
} = require('./_shared');

/**
 * GET /api/ops/customers?q=&limit=50
 * Pelanggan tersamar untuk Admin Operasional, baca-saja.
 * Nomor HP dan email tidak pernah utuh; pencarian hanya nama,
 * supaya tidak jadi alat menebak nomor/email. Blokir dan ubah
 * peran tetap khusus Super Admin.
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const authCtx = await requireOps(req, res);
  if (!authCtx) return;

  try {
    const query = req.query || {};
    const q = sanitizeText(query.q || '', 80).toLowerCase();
    const limit = parseLimit(query.limit, 50, 100);

    const snap = await db.collection('users')
      .where('role', '==', 'customer').limit(200).get();
    let customers = snap.docs.map((doc) => {
      const d = doc.data() || {};
      return {
        id: doc.id,
        name: cleanName(d.name),
        phoneMasked: maskPhone(d.phone || ''),
        emailMasked: maskEmail(d.email || ''),
        status: sanitizeText(d.status || 'active', 30),
        verificationStatus: sanitizeText(d.verificationStatus || 'verified', 30),
        createdAt: tsToIso(d.createdAt)
      };
    });
    if (q) {
      customers = customers.filter((c) => c.name.toLowerCase().includes(q));
    }
    customers = sortByNewest(customers).slice(0, limit);
    return sendSuccess(res, {
      customers,
      count: customers.length,
      generatedAt: new Date().toISOString()
    });
  } catch (err) {
    return fail(res, err, '[OPS_CUSTOMERS_ERROR]');
  }
};
