const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { requireSuperAdmin, writeAdminLog, tsToIso, fail } = require('./_shared');

/**
 * Promo/voucher dasar (Super Admin v2 Tahap A).
 *
 * Selaras dengan validasi server yang sudah ada di customer/order-create
 * (validateCouponServerSide): koleksi dicari berurutan promos, vouchers,
 * coupons berdasarkan field code; field yang dibaca: isActive, expiresAt,
 * serviceType, minOrder/minTransaction, discountType/type ('percent'),
 * discountValue/amount, maxDiscount.
 *
 * Panel mengelola koleksi 'promos' untuk promo baru. Promo lama di
 * vouchers/coupons tetap ditampilkan dan bisa diaktifkan/dinonaktifkan,
 * tetapi tidak dibuat baru di sana agar satu sumber kebenaran.
 *
 * Field aditif baru: startsAt, usageLimit, usedCount. order-create
 * diperbarui untuk menghormati ketiganya (lihat perubahan di file itu).
 *
 * GET  /api/admin/promos
 * POST /api/admin/promos { action: 'create' | 'set_active', ... }
 */
const COLLECTIONS = ['promos', 'vouchers', 'coupons'];
const SERVICES = ['all', 'reangbike', 'reangcar', 'reangfood', 'reangmart', 'reangjastip', 'reangexpress'];

function cleanCode(raw) {
  return sanitizeText(raw || '', 30).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
}

function mapPromo(collection, doc) {
  const d = doc.data() || {};
  const discountType = (d.discountType === 'percent' || d.type === 'percent') ? 'percent' : 'fixed';
  return {
    id: doc.id,
    collection,
    code: d.code || '',
    name: d.name || d.title || '',
    discountType,
    discountValue: Number(d.discountValue != null ? d.discountValue : (d.amount || 0)),
    maxDiscount: Number(d.maxDiscount || 0),
    minOrder: Number(d.minOrder != null ? d.minOrder : (d.minTransaction || 0)),
    serviceType: d.serviceType || 'all',
    isActive: d.isActive !== false,
    startsAt: tsToIso(d.startsAt),
    expiresAt: tsToIso(d.expiresAt),
    usageLimit: d.usageLimit != null ? Number(d.usageLimit) : null,
    usedCount: Number(d.usedCount || 0),
    createdAt: tsToIso(d.createdAt)
  };
}

function parseDateInput(value, label) {
  if (value === undefined || value === null || value === '') return { value: null };
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return { error: `${label} tidak valid.` };
  return { value: new Date(ms).toISOString() };
}

module.exports = async function handler(req, res) {
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    if (req.method === 'GET') {
      const snaps = await Promise.all(
        COLLECTIONS.map((col) => db.collection(col).limit(100).get())
      );
      const promos = [];
      snaps.forEach((snap, i) => {
        snap.docs.forEach((doc) => promos.push(mapPromo(COLLECTIONS[i], doc)));
      });
      promos.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      return sendSuccess(res, { promos, count: promos.length });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      const action = sanitizeText(body.action || '', 30);

      if (action === 'create') {
        const code = cleanCode(body.code);
        if (code.length < 3) {
          return sendError(res, 'Kode promo minimal 3 karakter (huruf, angka, - atau _).', 400, 'INVALID_CODE');
        }
        const discountType = body.discountType === 'percent' ? 'percent' : 'fixed';
        const discountValue = Math.round(Number(body.discountValue));
        if (!Number.isFinite(discountValue) || discountValue <= 0) {
          return sendError(res, 'Nilai diskon harus lebih dari 0.', 400, 'INVALID_DISCOUNT');
        }
        if (discountType === 'percent' && discountValue > 100) {
          return sendError(res, 'Diskon persen maksimal 100%.', 400, 'INVALID_DISCOUNT');
        }
        if (discountType === 'fixed' && discountValue > 1000000) {
          return sendError(res, 'Diskon nominal maksimal Rp 1.000.000.', 400, 'INVALID_DISCOUNT');
        }
        const maxDiscount = Math.max(0, Math.round(Number(body.maxDiscount || 0)) || 0);
        const minOrder = Math.max(0, Math.round(Number(body.minOrder || 0)) || 0);
        const serviceType = SERVICES.includes(body.serviceType) ? body.serviceType : 'all';
        const usageLimitRaw = body.usageLimit === '' || body.usageLimit == null ? null : Math.round(Number(body.usageLimit));
        if (usageLimitRaw !== null && (!Number.isFinite(usageLimitRaw) || usageLimitRaw < 1 || usageLimitRaw > 1000000)) {
          return sendError(res, 'Batas pakai harus antara 1 dan 1.000.000, atau kosongkan untuk tanpa batas.', 400, 'INVALID_USAGE_LIMIT');
        }
        const starts = parseDateInput(body.startsAt, 'Tanggal mulai');
        if (starts.error) return sendError(res, starts.error, 400, 'INVALID_DATE');
        const expires = parseDateInput(body.expiresAt, 'Tanggal berakhir');
        if (expires.error) return sendError(res, expires.error, 400, 'INVALID_DATE');
        if (starts.value && expires.value && Date.parse(expires.value) <= Date.parse(starts.value)) {
          return sendError(res, 'Tanggal berakhir harus setelah tanggal mulai.', 400, 'INVALID_DATE_RANGE');
        }

        // Kode harus unik di ketiga koleksi agar tidak ambigu saat validasi order.
        for (const col of COLLECTIONS) {
          const existing = await db.collection(col).where('code', '==', code).limit(1).get();
          if (!existing.empty) {
            return sendError(res, `Kode ${code} sudah dipakai. Pakai kode lain.`, 409, 'CODE_EXISTS');
          }
        }

        const ref = db.collection('promos').doc();
        const data = {
          code,
          name: sanitizeText(body.name || '', 80),
          discountType,
          discountValue,
          maxDiscount,
          minOrder,
          serviceType,
          isActive: body.isActive !== false,
          startsAt: starts.value,
          expiresAt: expires.value,
          usageLimit: usageLimitRaw,
          usedCount: 0,
          createdBy: authCtx.uid,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        };
        await ref.set(data);
        await writeAdminLog(authCtx, 'promo_create', 'promo', ref.id,
          `Buat promo ${code} (${discountType === 'percent' ? discountValue + '%' : 'Rp ' + discountValue.toLocaleString('id-ID')}, layanan ${serviceType})`);
        return sendSuccess(res, { id: ref.id, collection: 'promos', code }, 'Promo berhasil dibuat.');
      }

      if (action === 'set_active') {
        const collection = sanitizeText(body.collection || 'promos', 30);
        const id = sanitizeText(body.id || '', 80);
        if (!COLLECTIONS.includes(collection) || !id || typeof body.isActive !== 'boolean') {
          return sendError(res, 'Data promo tidak lengkap.', 400, 'BAD_REQUEST');
        }
        const ref = db.collection(collection).doc(id);
        const snap = await ref.get();
        if (!snap.exists) return sendError(res, 'Promo tidak ditemukan.', 404, 'NOT_FOUND');
        const promo = snap.data() || {};
        await ref.update({
          isActive: body.isActive,
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: authCtx.uid
        });
        await writeAdminLog(authCtx, body.isActive ? 'promo_activate' : 'promo_deactivate', 'promo', id,
          `${body.isActive ? 'Aktifkan' : 'Nonaktifkan'} promo ${promo.code || id}`);
        return sendSuccess(res, { id, collection, isActive: body.isActive }, 'Status promo diperbarui.');
      }

      return sendError(res, 'Aksi tidak dikenali.', 400, 'UNKNOWN_ACTION');
    }

    return methodNotAllowed(res, ['GET', 'POST']);
  } catch (err) {
    return fail(res, err, '[ADMIN_PROMOS_ERROR]');
  }
};
