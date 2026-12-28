const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { sendSuccess, sendError, methodNotAllowed } = require('../_lib/responseHelper');
const { requireSuperAdmin, writeAdminLog, fail } = require('./_shared');

/**
 * GET  /api/admin/settings — tarif efektif per layanan + komisi + nomor WA admin.
 * POST /api/admin/settings { pricing?: { reangbike: {baseFare, perKm, minFare, commissionPercent}, ... },
 *                             commissionPercent?: number, adminWhatsapp?: string }
 * Komisi di sini = komisi tarif/ongkir yang dibaca shared/ride-fare
 * (per layanan menang atas global, bawaan 15%, batas 0-50%).
 * Komisi merchant keputusan Yuti TIDAK diubah di sini: resto 15%,
 * Lapak UMKM 8% (di profil masing-masing); hanya ditampilkan sebagai
 * merchantCommission agar panel tidak mengarang angka.
 *
 * Struktur settings/pricing mengikuti yang dibaca customer/order-create:
 * field per layanan di level atas dokumen (atau di bawah rates). Penulisan
 * memakai merge per layanan agar field lain tidak hilang.
 */
const SERVICES = {
  reangbike: { name: 'ReangBike (Ojek Motor)', baseFare: 6000, perKm: 2500, minFare: 8000 },
  reangcar: { name: 'ReangCar (Taksi Mobil)', baseFare: 12000, perKm: 4500, minFare: 15000 },
  reangfood: { name: 'ReangFood (Kuliner)', baseFare: 7000, perKm: 2500, minFare: 8000 },
  reangmart: { name: 'ReangMart (Belanja Harian)', baseFare: 7000, perKm: 2500, minFare: 8000 },
  reangjastip: { name: 'ReangJastip (Titip Beli)', baseFare: 8000, perKm: 3000, minFare: 10000 },
  reangexpress: { name: 'ReangExpress (Kirim Paket)', baseFare: 7000, perKm: 2500, minFare: 8000 }
};

const LIMITS = {
  baseFare: { min: 3000, max: 100000, label: 'Tarif dasar' },
  perKm: { min: 1000, max: 50000, label: 'Tarif per km' },
  minFare: { min: 5000, max: 200000, label: 'Tarif minimum' }
};

const DEFAULT_COMMISSION_PERCENT = 15;
const MERCHANT_COMMISSION = { resto: 15, lapakUmkm: 8 };

function cleanCommission(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 50) return undefined; // tidak valid
  return Math.round(n * 10) / 10;
}

function cleanPhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  if (digits.length < 9 || digits.length > 15) return null;
  return digits;
}

async function readSettings() {
  const [pricingSnap, generalSnap] = await Promise.all([
    db.collection('settings').doc('pricing').get(),
    db.collection('settings').doc('general').get()
  ]);
  const pricingDoc = pricingSnap.exists ? (pricingSnap.data() || {}) : {};
  const generalDoc = generalSnap.exists ? (generalSnap.data() || {}) : {};

  const globalCommission = cleanCommission(
    pricingDoc.commissionPercent != null ? pricingDoc.commissionPercent
      : (pricingDoc.rates && pricingDoc.rates.commissionPercent));
  const pricing = {};
  for (const [key, def] of Object.entries(SERVICES)) {
    const cfg = pricingDoc[key] || (pricingDoc.rates && pricingDoc.rates[key]) || {};
    const svcCommission = cleanCommission(cfg.commissionPercent);
    pricing[key] = {
      name: def.name,
      baseFare: Number(cfg.baseFare || def.baseFare),
      perKm: Number(cfg.perKm || def.perKm),
      minFare: Number(cfg.minFare || def.minFare),
      // Selalu kirim angka efektif (sama seperti ride-fare: per layanan >
      // global > 15) supaya kolom komisi panel selalu tampil dari server.
      commissionPercent: svcCommission != null ? svcCommission
        : (globalCommission != null ? globalCommission : DEFAULT_COMMISSION_PERCENT),
      source: pricingDoc[key] || (pricingDoc.rates && pricingDoc.rates[key]) ? 'firestore' : 'default'
    };
  }
  return {
    pricing,
    commissionPercent: globalCommission != null ? globalCommission : DEFAULT_COMMISSION_PERCENT,
    merchantCommission: { ...MERCHANT_COMMISSION },
    adminWhatsapp: cleanPhone(generalDoc.adminWhatsapp || generalDoc.whatsapp || generalDoc.csPhone) || ''
  };
}

module.exports = async function handler(req, res) {
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    if (req.method === 'GET') {
      return sendSuccess(res, await readSettings());
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      const changes = [];

      if (body.pricing && typeof body.pricing === 'object') {
        const update = {};
        for (const [key, cfg] of Object.entries(body.pricing)) {
          if (!SERVICES[key] || !cfg || typeof cfg !== 'object') continue;
          const clean = {};
          for (const field of Object.keys(LIMITS)) {
            if (cfg[field] === undefined) continue;
            const value = Math.round(Number(cfg[field]));
            const lim = LIMITS[field];
            if (!Number.isFinite(value) || value < lim.min || value > lim.max) {
              return sendError(
                res,
                `${lim.label} ${SERVICES[key].name} harus antara Rp ${lim.min.toLocaleString('id-ID')} dan Rp ${lim.max.toLocaleString('id-ID')}.`,
                400,
                'INVALID_PRICING'
              );
            }
            clean[field] = value;
          }
          if (cfg.commissionPercent !== undefined) {
            const commission = cleanCommission(cfg.commissionPercent);
            if (commission == null) {
              return sendError(res,
                `Komisi ${SERVICES[key].name} harus antara 0% dan 50%.`,
                400, 'INVALID_COMMISSION');
            }
            clean.commissionPercent = commission;
          }
          if (Object.keys(clean).length > 0) {
            update[key] = clean;
            changes.push(`tarif ${key}`);
          }
        }
        if (Object.keys(update).length > 0) {
          update.updatedAt = FieldValue.serverTimestamp();
          update.updatedBy = authCtx.uid;
          await db.collection('settings').doc('pricing').set(update, { merge: true });
        }
      }

      if (body.commissionPercent !== undefined) {
        const commission = cleanCommission(body.commissionPercent);
        if (commission == null) {
          return sendError(res, 'Komisi untuk semua layanan harus antara 0% dan 50%.', 400, 'INVALID_COMMISSION');
        }
        await db.collection('settings').doc('pricing').set({
          commissionPercent: commission,
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: authCtx.uid
        }, { merge: true });
        changes.push(`komisi global ${commission}%`);
      }

      if (typeof body.adminWhatsapp === 'string') {
        const phone = cleanPhone(body.adminWhatsapp);
        if (phone === null) {
          return sendError(res, 'Nomor WhatsApp admin tidak valid (9-15 digit).', 400, 'INVALID_PHONE');
        }
        await db.collection('settings').doc('general').set({
          adminWhatsapp: phone || null,
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: authCtx.uid
        }, { merge: true });
        changes.push(phone ? 'nomor WA admin diatur' : 'nomor WA admin dikosongkan');
      }

      if (changes.length === 0) {
        return sendError(res, 'Tidak ada perubahan yang dikirim.', 400, 'NO_CHANGES');
      }

      await writeAdminLog(authCtx, 'settings_update', 'settings', 'pricing/general', `Ubah pengaturan: ${changes.join(', ')}`);
      return sendSuccess(res, await readSettings(), 'Pengaturan tersimpan.');
    }

    return methodNotAllowed(res, ['GET', 'POST']);
  } catch (err) {
    return fail(res, err, '[ADMIN_SETTINGS_ERROR]');
  }
};
