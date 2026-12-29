const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendError, sanitizeText, maskPhone } = require('../_lib/responseHelper');
const { canonicalStatusOf, legacyOrderStatusOf, driverIdOf } = require('../shared/order-status');

/**
 * Penjaga + penyamar bersama endpoint Admin Operasional (/api/ops/*).
 *
 * Batas akses Admin Ops (baca + aksi aman, TANPA uang):
 * - Hanya role admin_ops dan super_admin. Endpoint /api/admin/* tetap
 *   khusus super_admin dan TIDAK dilonggarkan oleh file ini.
 * - Tulis hanya aksi aman (ops/orders, ops/tickets, ops/broadcast):
 *   wajib alasan, tercatat activity_logs dalam transaksi yang sama, dan
 *   tidak pernah menyetujui uang/bukti/mitra, memblokir permanen, atau
 *   mengubah tarif/peran — itu wilayah Super Admin.
 * - Respons dibangun dengan whitelist field: nomor HP/email/plat selalu
 *   tersamar, dan field uang (nominal, saldo, komisi, rekening), bukti
 *   bayar/foto struk, kode unik QRIS, kode terima paket, isi chat, dan
 *   koordinat persis driver TIDAK pernah dikirim.
 * - Satu pengecualian koordinat: titik SOS yang masih terbuka dikirim
 *   karena pelapor menekan tombol darurat memang untuk dibantu.
 */
async function requireOps(req, res, opts) {
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return null;
  if (!requireRole(authCtx, res, ['admin_ops', 'super_admin'])) return null;
  const write = Boolean(opts && opts.write);
  if (!checkRateLimit(req, res, write
    ? { prefix: 'ops_write', maxRequests: 30, windowMs: 60000, uid: authCtx.uid }
    : { prefix: 'ops', maxRequests: 90, windowMs: 60000, uid: authCtx.uid })) {
    return null;
  }
  return authCtx;
}

function tsToIso(value) {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value.toDate().toISOString();
  if (value._seconds) return new Date(value._seconds * 1000).toISOString();
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

function fail(res, err, logLabel) {
  console.error(logLabel, err);
  return sendError(res, 'Terjadi kesalahan pada server. Silakan coba lagi.', 500, 'INTERNAL_ERROR');
}

function parseLimit(raw, fallback, max) {
  let limit = Number(raw || fallback);
  if (!Number.isFinite(limit)) limit = fallback;
  return Math.max(1, Math.min(max || 100, Math.floor(limit)));
}

function maskEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  const at = clean.indexOf('@');
  if (at < 1) return '-';
  return clean.slice(0, 1) + '***' + clean.slice(at);
}

function maskPlate(plate) {
  const clean = String(plate || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (clean.length < 4) return clean ? '****' : '-';
  return clean.slice(0, 1) + ' ****' + clean.slice(-2);
}

/**
 * Bersihkan teks bebas (catatan, pesan komplain, alasan) sebelum dikirim
 * atau disimpan dari aksi ops: buang email, tautan (bukti/foto), nominal
 * Rp, dan rangkaian digit panjang (nomor HP/rekening/nominal polos),
 * supaya teks bebas tidak jadi jalan bocor nomor utuh / uang / bukti.
 */
function scrubText(value, maxLength) {
  let text = sanitizeText(String(value == null ? '' : value), maxLength || 300);
  text = text.replace(/https?:\/\/\S+/gi, '[tautan disembunyikan]');
  text = text.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[email disembunyikan]');
  text = text.replace(/rp\.?\s*[\d][\d.,]*/gi, '[nominal disembunyikan]');
  text = text.replace(/\+?\d[\d\s.-]{6,}\d/g, '[nomor disembunyikan]');
  text = text.replace(/\d{6,}/g, '[nomor disembunyikan]');
  return text;
}

/** Alasan wajib semua aksi tulis ops; null bila kosong/terlalu pendek. */
function parseReason(body, maxLength) {
  const reason = scrubText((body && body.reason) || '', maxLength || 300);
  return reason.length >= 3 ? reason : null;
}

/**
 * Dokumen activity_logs untuk ditulis di dalam transaksi aksi ops, supaya
 * aksi dan catatannya berhasil/gagal bersama. Bentuknya sama dengan
 * shared/activity-log; ringkasan dibersihkan dari nomor/nominal/tautan.
 */
function activityDoc(authCtx, action, summary, targetType, targetId, metadata) {
  const user = (authCtx && authCtx.user) || {};
  const cleanMeta = {};
  if (metadata && typeof metadata === 'object') {
    for (const [key, value] of Object.entries(metadata).slice(0, 10)) {
      if (typeof value === 'string' && value) cleanMeta[key] = scrubText(value, 120);
      else if (typeof value === 'boolean') cleanMeta[key] = value;
      else if (typeof value === 'number' && Number.isFinite(value)) cleanMeta[key] = value;
    }
  }
  return {
    actorUid: String((authCtx && authCtx.uid) || ''),
    actorName: cleanName(user.name),
    actorEmail: String((authCtx && authCtx.email) || user.email || '').toLowerCase().slice(0, 120),
    actorRole: ['admin_ops', 'super_admin'].includes(user.role) ? user.role : 'admin_ops',
    action: sanitizeText(action || '', 60),
    summary: scrubText(summary || '', 300),
    targetType: sanitizeText(targetType || '', 40),
    targetId: sanitizeText(targetId || '', 80),
    metadata: cleanMeta,
    createdAt: FieldValue.serverTimestamp()
  };
}

/** Error berkode untuk membatalkan transaksi, lalu dipetakan handler. */
function codedError(code, message, statusCode) {
  const err = new Error(message || code);
  err.code = code;
  err.statusCode = statusCode || 409;
  return err;
}

function cleanName(value, maxLength) {
  return scrubText(value, maxLength || 80);
}

const ACTIVE_ORDER_STATUSES = [
  'waiting_resto', 'searching_driver', 'driver_assigned', 'driver_arrived',
  'shopping_in_progress', 'picked_up', 'on_the_way'
];
const KNOWN_ORDER_STATUSES = ACTIVE_ORDER_STATUSES.concat(['completed', 'cancelled']);
const KNOWN_SERVICES = [
  'reangbike', 'reangcar', 'reangfood', 'reangmart', 'reangjastip',
  'reangexpress', 'reangbelanja'
];

/**
 * Status bayar yang aman dibatalkan Admin Ops: belum ada uang masuk yang
 * perlu dikembalikan/disetujui. QRIS/transfer yang menunggu, buktinya
 * masuk, atau sudah sah = wilayah Super Admin (uang), ops ditolak server.
 */
const OPS_CANCEL_SAFE_PAYMENT_STATUSES = [
  'cash_on_delivery', 'pay_on_delivery',
  'qris_rejected', 'proof_rejected', 'transfer_rejected', 'qris_revoked'
];

function isOpsCancelPaymentSafe(order) {
  const d = order || {};
  const paymentStatus = String(d.paymentStatus || '').toLowerCase();
  if (OPS_CANCEL_SAFE_PAYMENT_STATUSES.includes(paymentStatus)) return true;
  // Order lama tanpa paymentStatus hanya aman bila tunai.
  return !paymentStatus && String(d.paymentMethod || 'cash').toLowerCase() === 'cash';
}

/** Driver sudah membelanjakan uang titipan jastip: tidak boleh dilepas/batal ops. */
function hasJastipSpent(order) {
  const d = order || {};
  return Array.isArray(d.stops) && d.stops.some(
    (st) => st && (st.status === 'bought' || st.receiptVerified));
}

/**
 * Petunjuk aksi aman untuk UI. Hanya tampilan; server memeriksa ulang
 * di dalam transaksi saat aksi benar-benar dijalankan.
 */
function opsActionsFor(order) {
  const d = order || {};
  const status = canonicalStatusOf(d);
  const hasDriver = Boolean(driverIdOf(d));
  return {
    canCancel: ['waiting_resto', 'searching_driver'].includes(status) &&
      !hasDriver && isOpsCancelPaymentSafe(d) && !hasJastipSpent(d),
    canReleaseDriver: ['driver_assigned', 'driver_arrived'].includes(status) &&
      hasDriver && !hasJastipSpent(d)
  };
}

function minutesSince(iso) {
  if (!iso) return null;
  const ms = Date.now() - Date.parse(iso);
  return Number.isNaN(ms) ? null : Math.max(0, Math.round(ms / 60000));
}

/** Whitelist pesanan untuk Admin Ops: tanpa nominal, bukti, kode, nomor utuh. */
function mapOrder(doc) {
  const d = (doc && typeof doc.data === 'function' ? doc.data() : doc) || {};
  const id = (doc && doc.id) || d.id || '';
  const createdAt = tsToIso(d.createdAt);
  const paymentMethod = ['cash', 'qris', 'transfer'].includes(d.paymentMethod)
    ? d.paymentMethod : '';
  const st = canonicalStatusOf(d);
  return {
    id,
    orderCode: sanitizeText(d.orderCode || '', 30),
    serviceType: sanitizeText(d.serviceType || '', 30),
    serviceName: sanitizeText(d.serviceName || '', 60),
    // status kanonis; orderStatus hanya turunan respons, bukan simpanan.
    status: sanitizeText(st, 40),
    orderStatus: sanitizeText(legacyOrderStatusOf(st, d), 40),
    customerName: cleanName(d.customerName),
    customerPhoneMasked: maskPhone(d.customerPhone || ''),
    hasDriver: Boolean(driverIdOf(d)),
    driverName: cleanName(d.driverName || (d.driverSnapshot && d.driverSnapshot.name)),
    driverPlateMasked: maskPlate(d.driverPlate || (d.driverSnapshot && d.driverSnapshot.plateNumber)),
    driverVehicle: sanitizeText(
      d.driverVehicle || (d.driverSnapshot && d.driverSnapshot.vehicleType) || '', 30),
    storeName: cleanName(d.storeName, 120),
    pickupAddress: scrubText((d.pickup && d.pickup.address) || '', 180),
    dropoffAddress: scrubText((d.dropoff && d.dropoff.address) || '', 180),
    distanceKm: Number.isFinite(Number(d.distanceKm)) ? Number(d.distanceKm) : null,
    items: Array.isArray(d.items) ? d.items.slice(0, 30).map((it) => ({
      name: scrubText((it && it.name) || '', 120),
      qty: Number((it && (it.qty || it.quantity)) || 1)
    })) : [],
    stops: Array.isArray(d.stops) ? d.stops.slice(0, 5).map((st) => ({
      storeName: cleanName(st && st.storeName, 120),
      address: scrubText((st && st.address) || '', 180),
      status: sanitizeText((st && st.status) || '', 40)
    })) : [],
    recipientName: cleanName(d.recipientName),
    packageType: scrubText(d.packageType || '', 80),
    // Resi paket bukan kode terima; tetap dibersihkan dari digit panjang.
    resiNumber: scrubText(d.resiNumber || '', 40),
    notes: scrubText(d.notes || '', 300),
    paymentMethod,
    hasReport: Boolean(d.hasReport),
    cancelReason: scrubText(d.cancelReason || '', 200),
    waitingMinutes: ACTIVE_ORDER_STATUSES.includes(st) ? minutesSince(createdAt) : null,
    opsActions: opsActionsFor(d),
    createdAt,
    updatedAt: tsToIso(d.updatedAt)
  };
}

function isMangkalActive(profile, nowMs) {
  const m = profile && profile.mangkalActive;
  if (!m || typeof m !== 'object' || m.closedManually) return false;
  const expiresIso = tsToIso(m.expiresAt);
  return Boolean(expiresIso) && Date.parse(expiresIso) > (nowMs || Date.now());
}

async function countOf(query) {
  try {
    const snap = await query.count().get();
    return snap.data().count || 0;
  } catch (_) {
    return null;
  }
}

/** Awal hari ini waktu Jakarta (WIB) sebagai Date UTC. */
function startOfJakartaDay() {
  const now = new Date();
  const jakarta = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  const startUtc = Date.UTC(
    jakarta.getUTCFullYear(), jakarta.getUTCMonth(), jakarta.getUTCDate()
  ) - 7 * 60 * 60 * 1000;
  return new Date(startUtc);
}

function sortByNewest(list, field) {
  return list.sort((a, b) =>
    String(b[field || 'createdAt'] || '').localeCompare(String(a[field || 'createdAt'] || '')));
}

module.exports = {
  db,
  FieldValue,
  requireOps,
  tsToIso,
  fail,
  parseLimit,
  maskEmail,
  maskPlate,
  maskPhone,
  scrubText,
  cleanName,
  sanitizeText,
  parseReason,
  activityDoc,
  codedError,
  mapOrder,
  opsActionsFor,
  isOpsCancelPaymentSafe,
  hasJastipSpent,
  isMangkalActive,
  countOf,
  startOfJakartaDay,
  sortByNewest,
  ACTIVE_ORDER_STATUSES,
  KNOWN_ORDER_STATUSES,
  KNOWN_SERVICES
};
