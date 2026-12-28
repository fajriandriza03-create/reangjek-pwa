const { db } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendError, sanitizeText, maskPhone } = require('../_lib/responseHelper');

/**
 * Penjaga + penyamar bersama endpoint Admin Operasional (/api/ops/*).
 *
 * Batas akses (keputusan Yuti, panel Admin Ops lihat-saja untuk uang):
 * - Hanya role admin_ops dan super_admin. Endpoint /api/admin/* tetap
 *   khusus super_admin dan TIDAK dilonggarkan oleh file ini.
 * - Semua endpoint ops hanya GET (baca-saja). Tidak ada aksi tulis.
 * - Respons dibangun dengan whitelist field: nomor HP/email/plat selalu
 *   tersamar, dan field uang (nominal, saldo, komisi, rekening), bukti
 *   bayar/foto struk, kode unik QRIS, kode terima paket, isi chat, dan
 *   koordinat persis driver TIDAK pernah dikirim.
 * - Satu pengecualian koordinat: titik SOS dikirim karena pelapor menekan
 *   tombol darurat memang untuk dibantu Admin Operasional.
 */
async function requireOps(req, res) {
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return null;
  if (!requireRole(authCtx, res, ['admin_ops', 'super_admin'])) return null;
  if (!checkRateLimit(req, res, { prefix: 'ops', maxRequests: 90, windowMs: 60000, uid: authCtx.uid })) {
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
 * Bersihkan teks bebas (catatan, pesan komplain, alasan) sebelum dikirim:
 * buang rangkaian digit panjang (nomor HP/rekening) dan nominal Rp,
 * supaya teks bebas tidak jadi jalan bocor nomor utuh / uang.
 */
function scrubText(value, maxLength) {
  let text = sanitizeText(String(value == null ? '' : value), maxLength || 300);
  text = text.replace(/rp\.?\s*[\d][\d.,]*/gi, '[nominal disembunyikan]');
  text = text.replace(/\+?\d[\d\s.-]{6,}\d/g, '[nomor disembunyikan]');
  return text;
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
  return {
    id,
    orderCode: sanitizeText(d.orderCode || '', 30),
    serviceType: sanitizeText(d.serviceType || '', 30),
    serviceName: sanitizeText(d.serviceName || '', 60),
    status: sanitizeText(d.status || '', 40),
    orderStatus: sanitizeText(d.orderStatus || '', 40),
    customerName: cleanName(d.customerName),
    customerPhoneMasked: maskPhone(d.customerPhone || ''),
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
    resiNumber: sanitizeText(d.resiNumber || '', 40),
    notes: scrubText(d.notes || '', 300),
    paymentMethod,
    hasReport: Boolean(d.hasReport),
    cancelReason: scrubText(d.cancelReason || '', 200),
    waitingMinutes: ACTIVE_ORDER_STATUSES.includes(d.status) ? minutesSince(createdAt) : null,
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
  mapOrder,
  isMangkalActive,
  countOf,
  startOfJakartaDay,
  sortByNewest,
  ACTIVE_ORDER_STATUSES,
  KNOWN_ORDER_STATUSES,
  KNOWN_SERVICES
};
