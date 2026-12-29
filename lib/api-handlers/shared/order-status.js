'use strict';

/**
 * Satu sumber kebenaran status order: field `status` huruf kecil.
 *
 * Dokumen lama bisa tidak sinkron: sebagian penulis lama hanya menulis
 * `orderStatus` huruf besar (mis. resto menerima order -> SEARCHING_DRIVER
 * sementara `status` masih waiting_resto), sebagian hanya menulis `status`
 * (driver mengambil order -> driver_assigned sementara `orderStatus` masih
 * SEARCHING_DRIVER), dan driver lama tersimpan di `driverUid` bukan
 * `driverId`. Helper ini membaca dokumen lama itu secara aman dan memberi
 * patch tulis yang menghapus field lama, supaya tidak ada sumber kedua.
 *
 * Status kanonis (satu-satunya yang boleh disimpan):
 *   waiting_resto -> searching_driver -> driver_assigned -> driver_arrived
 *   -> shopping_in_progress / picked_up -> on_the_way -> completed
 *   cancelled (terminal; termasuk order ditolak resto/lapak, dibedakan
 *   lewat cancelledBy + cancelReason — UI pelanggan mengenal `cancelled`
 *   sebagai terminal "Dibatalkan", bukan `rejected`).
 *
 * `orderStatus` huruf besar TIDAK disimpan lagi. Untuk UI resto/lapak yang
 * masih membacanya, turunkan dari status kanonis lewat legacyOrderStatusOf()
 * di respons API saja.
 */

const CANONICAL_STATUSES = [
  'waiting_resto',
  'searching_driver',
  'driver_assigned',
  'driver_arrived',
  'shopping_in_progress',
  'picked_up',
  'on_the_way',
  'completed',
  'cancelled'
];

const TERMINAL_STATUSES = ['completed', 'cancelled'];

// Urutan kemajuan jalur order. shopping_in_progress dan picked_up adalah
// cabang sejajar (jastip belanja vs paket diambil), jadi peringkatnya sama.
const PROGRESS_RANK = {
  waiting_resto: 0,
  searching_driver: 1,
  driver_assigned: 2,
  driver_arrived: 3,
  shopping_in_progress: 4,
  picked_up: 4,
  on_the_way: 5,
  completed: 6,
  cancelled: 6
};

// Nama lama / alias yang pernah ditulis penulis atau dibaca UI lama.
const STATUS_ALIASES = {
  waiting_resto: 'waiting_resto',
  searching_driver: 'searching_driver',
  pending: 'searching_driver',
  driver_assigned: 'driver_assigned',
  accepted: 'driver_assigned',
  driver_accepted: 'driver_assigned',
  driver_arrived: 'driver_arrived',
  arrived_pickup: 'driver_arrived',
  shopping_in_progress: 'shopping_in_progress',
  shopping: 'shopping_in_progress',
  picked_up: 'picked_up',
  on_the_way: 'on_the_way',
  delivering: 'on_the_way',
  in_transit: 'on_the_way',
  completed: 'completed',
  selesai: 'completed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  rejected: 'cancelled',
  dibatalkan: 'cancelled',
  ditolak: 'cancelled'
};

const LEGACY_ORDER_STATUS = {
  waiting_resto: 'WAITING_RESTO',
  searching_driver: 'SEARCHING_DRIVER',
  driver_assigned: 'DRIVER_ACCEPTED',
  driver_arrived: 'DRIVER_ARRIVED',
  shopping_in_progress: 'SHOPPING_IN_PROGRESS',
  picked_up: 'PICKED_UP',
  on_the_way: 'ON_THE_WAY',
  completed: 'COMPLETED',
  cancelled: 'CANCELLED'
};

/** Normalisasi satu nilai status mentah ke kanonis, atau null bila tak dikenal. */
function normalizeStatus(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  return STATUS_ALIASES[key] || null;
}

function isTerminalStatus(status) {
  return TERMINAL_STATUSES.includes(normalizeStatus(status));
}

/** Driver order dari field kanonis maupun lama. */
function driverIdOf(order) {
  const o = order || {};
  return o.driverId || o.driverUid ||
    (o.driverSnapshot && (o.driverSnapshot.driverId || o.driverSnapshot.uid)) ||
    null;
}

function timestampMs(value) {
  if (!value) return 0;
  if (typeof value._seconds === 'number') return value._seconds * 1000;
  if (typeof value.seconds === 'number') return value.seconds * 1000;
  if (typeof value.toDate === 'function') {
    const d = value.toDate();
    return d && Number.isFinite(d.getTime()) ? d.getTime() : 0;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Status kanonis dari dokumen order lama yang mungkin tidak sinkron.
 *
 * Aturan aman:
 * 1. Terminal (completed/cancelled, termasuk REJECTED lama) menang atas
 *    status berjalan apa pun di field sebelahnya.
 * 2. Bila kedua field terminal tetapi berbeda, yang cap waktunya lebih
 *    akhir menang; tanpa cap waktu yang jelas, completed menang (uang
 *    sudah diselesaikan, tidak boleh terbaca batal).
 * 3. Bila satu field lebih maju, yang lebih maju dipakai HANYA bila
 *    konsisten dengan bukti di dokumen: tahap driver
 *    (driver_assigned ke atas) wajib punya driverId/driverUid. Tahap
 *    searching_driver tidak butuh bukti tambahan karena penulis lama
 *    resto memang hanya memajukan orderStatus saat menerima order.
 * 4. kitchenReady berarti dapur sudah menerima order, jadi order tidak
 *    boleh terbaca masih waiting_resto.
 * 5. Nilai tak dikenal di kedua field dikembalikan apa adanya (huruf
 *    kecil) supaya guard pemanggil menolaknya, bukan mengarang status.
 */
function canonicalStatusOf(order) {
  const o = order || {};
  const fromStatus = normalizeStatus(o.status);
  const fromLegacy = normalizeStatus(o.orderStatus);

  let result = null;
  const statusTerminal = fromStatus && TERMINAL_STATUSES.includes(fromStatus);
  const legacyTerminal = fromLegacy && TERMINAL_STATUSES.includes(fromLegacy);

  if (statusTerminal && legacyTerminal && fromStatus !== fromLegacy) {
    const completedMs = timestampMs(o.completedAt);
    const cancelledMs = timestampMs(o.cancelledAt);
    result = cancelledMs > completedMs ? 'cancelled' : 'completed';
  } else if (statusTerminal) {
    result = fromStatus;
  } else if (legacyTerminal) {
    result = fromLegacy;
  } else if (fromStatus && fromLegacy) {
    if (fromStatus === fromLegacy) {
      result = fromStatus;
    } else {
      const advanced = PROGRESS_RANK[fromStatus] >= PROGRESS_RANK[fromLegacy]
        ? fromStatus : fromLegacy;
      const behind = advanced === fromStatus ? fromLegacy : fromStatus;
      // Tahap driver tanpa driver tercatat tidak konsisten: jangan
      // memajukan order ke tahap yang tidak ada pelakunya.
      const needsDriver = PROGRESS_RANK[advanced] >= PROGRESS_RANK.driver_assigned;
      result = needsDriver && !driverIdOf(o) ? behind : advanced;
    }
  } else {
    result = fromStatus || fromLegacy;
  }

  if (!result) {
    const raw = typeof o.status === 'string' && o.status.trim()
      ? o.status
      : (typeof o.orderStatus === 'string' ? o.orderStatus : '');
    return raw.trim().toLowerCase();
  }

  if (result === 'waiting_resto' && o.kitchenReady) return 'searching_driver';
  return result;
}

/**
 * Patch tulis status: menulis `status` kanonis dan MENGHAPUS field lama
 * `orderStatus` + `driverUid` supaya tidak ada sumber kedua. Bila dokumen
 * lama hanya punya driverUid, nilainya dimigrasikan ke driverId dulu
 * (kecuali pemanggil menimpa driverId sesudah spread patch ini).
 */
function statusPatch(status, FieldValue, order) {
  const canonical = normalizeStatus(status);
  if (!canonical || !CANONICAL_STATUSES.includes(canonical)) {
    throw new Error('INVALID_ORDER_STATUS: ' + String(status));
  }
  if (!FieldValue || typeof FieldValue.delete !== 'function') {
    throw new Error('statusPatch butuh FieldValue.delete');
  }
  const patch = {
    status: canonical,
    orderStatus: FieldValue.delete(),
    driverUid: FieldValue.delete()
  };
  const o = order || {};
  if (!o.driverId && o.driverUid) patch.driverId = o.driverUid;
  return patch;
}

/**
 * Patch pembersih untuk penulis yang menyentuh dokumen order tanpa
 * mengubah status: tulis ulang status kanonisnya dan hapus field lama.
 * Status tak dikenal tidak diutak-atik ({}), jangan mengarang.
 */
function cleanupPatch(order, FieldValue) {
  const canonical = canonicalStatusOf(order);
  if (!CANONICAL_STATUSES.includes(canonical)) return {};
  return statusPatch(canonical, FieldValue, order);
}

/**
 * Turunan orderStatus huruf besar untuk respons API (UI resto/lapak lama).
 * BUKAN untuk disimpan. Order batal oleh resto/lapak terbaca REJECTED di
 * dapur, sementara status kanonis ke pelanggan tetap `cancelled`.
 */
function legacyOrderStatusOf(status, order) {
  const canonical = normalizeStatus(status) || canonicalStatusOf(order);
  if (!canonical) return '';
  if (canonical === 'cancelled' && order &&
      ['resto', 'lapak_umkm', 'restaurant', 'merchant'].includes(order.cancelledBy)) {
    return 'REJECTED';
  }
  return LEGACY_ORDER_STATUS[canonical] || canonical.toUpperCase();
}

module.exports = {
  CANONICAL_STATUSES,
  TERMINAL_STATUSES,
  normalizeStatus,
  isTerminalStatus,
  driverIdOf,
  canonicalStatusOf,
  statusPatch,
  cleanupPatch,
  legacyOrderStatusOf
};
