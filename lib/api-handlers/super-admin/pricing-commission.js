const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { DEFAULT_TARIFFS } = require('../_lib/geoIndramayu');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeNumber,
  sanitizeText,
  getClientIp
} = require('../_lib/responseHelper');

const SETTINGS_DOC = () => db.collection('system_settings').doc('master');

/**
 * Manajemen Tarif Layanan & Persentase Komisi Mitra ReangJek
 * GET  /api/super-admin/pricing-commission -> Ambil seluruh skema tarif
 * POST /api/super-admin/pricing-commission -> Update tarif & komisi per layanan
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'sa_pricing', maxRequests: 40, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  if (req.method === 'GET') {
    const snap = await SETTINGS_DOC().get();
    const savedTariffs = snap.exists && snap.data().tariffs ? snap.data().tariffs : {};

    const merged = {};
    for (const key of Object.keys(DEFAULT_TARIFFS)) {
      merged[key] = {
        ...DEFAULT_TARIFFS[key],
        ...(savedTariffs[key] || {})
      };
    }

    return sendSuccess(res, { tariffs: merged });
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const serviceType = sanitizeText(body.serviceType || '', 40);

    if (!DEFAULT_TARIFFS[serviceType]) {
      return sendError(res, 'Jenis layanan tidak valid.', 400, 'INVALID_SERVICE_TYPE');
    }

    const updatedRule = {
      baseFare: sanitizeNumber(body.baseFare, DEFAULT_TARIFFS[serviceType].baseFare, 1000, 1000000),
      perKm: sanitizeNumber(body.perKm, DEFAULT_TARIFFS[serviceType].perKm, 0, 100000),
      minDistanceKm: sanitizeNumber(body.minDistanceKm, DEFAULT_TARIFFS[serviceType].minDistanceKm, 0, 20),
      platformFee: sanitizeNumber(body.platformFee, DEFAULT_TARIFFS[serviceType].platformFee, 0, 100000),
      commissionPct: sanitizeNumber(body.commissionPct, DEFAULT_TARIFFS[serviceType].commissionPct, 0, 50)
    };

    const snap = await SETTINGS_DOC().get();
    const existingTariffs = snap.exists && snap.data().tariffs ? snap.data().tariffs : {};

    const nextTariffs = {
      ...DEFAULT_TARIFFS,
      ...existingTariffs,
      [serviceType]: updatedRule
    };

    await SETTINGS_DOC().set(
      {
        tariffs: nextTariffs,
        updatedBy: authCtx.uid,
        updatedAt: FieldValue.serverTimestamp()
      },
      { merge: true }
    );

    await db.collection('audit_logs').add({
      actorUid: authCtx.uid,
      action: 'UPDATE_TARIFF_RULE',
      target: `${serviceType} (Dasar: Rp${updatedRule.baseFare}, Komisi: ${updatedRule.commissionPct}%)`,
      ip: getClientIp(req),
      timestamp: FieldValue.serverTimestamp()
    });

    return sendSuccess(res, { tariffs: nextTariffs }, `Tarif & komisi ${serviceType} berhasil disimpan.`);
  }
};
