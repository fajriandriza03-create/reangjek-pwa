const crypto = require('crypto');
const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { logActivity, rupiah } = require('../shared/activity-log');
const { isTalanganOrder, priceCapOf, receiptApproved, finalTotalOf,
  walletCreditAmountOf } = require('../shared/jastip-talangan');
const { canonicalStatusOf, statusPatch, legacyOrderStatusOf } =
  require('../shared/order-status');

const ACTIVE_STATUSES = ['driver_assigned', 'driver_arrived',
  'shopping_in_progress', 'picked_up', 'on_the_way'];
const MAX_EXTRA_FEE_PER_ADD = 100000;
const MAX_EXTRA_FEE_TOTAL = 200000;

// Order lama bisa hanya punya driverUid; order baru hanya driverId.
function ownsOrder(data, uid) {
  return Boolean(data) && Boolean(uid) &&
    (data.driverId === uid || data.driverUid === uid);
}

function isDriverVerified(user) {
  // Akun lama tanpa verificationStatus dianggap terverifikasi
  // (grandfathered); yang eksplisit belum/ditolak tidak boleh ambil order.
  return !['pending', 'rejected', 'unverified', 'suspended']
    .includes(String(user?.verificationStatus || '').toLowerCase()) &&
    user?.status !== 'suspended';
}

function calcDistanceKm(lat1, lng1, lat2, lng2) {
  if (!lat1 || !lng1 || !lat2 || !lng2) return 1.5;
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return Number((R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))).toFixed(1));
}

function isVehicleMatch(driverVehicle, serviceType) {
  // Nilai persetujuan admin bisa 'CAR'/'MOTOR' huruf besar, UI bisa
  // 'Mobil'/'Motor'; samakan dulu sebelum membandingkan.
  const v = String(driverVehicle || 'motor').trim().toLowerCase();
  const svc = String(serviceType || '').trim().toLowerCase();
  const isCar = ['mobil', 'car', 'roda empat', 'roda4'].includes(v);
  const isBike = ['motor', 'bike', 'sepeda motor', 'roda dua', 'roda2'].includes(v);
  // Driver mobil hanya ReangCar. Semua layanan lain
  // (ReangBike/ReangFood/ReangMart/ReangJastip/ReangExpress)
  // hanya driver motor.
  if (svc === 'reangcar') return isCar;
  return isBike;
}

function vehicleOf(user) {
  return user?.vehicleType || user?.vehicleKind || user?.vehicle || '';
}

// --- Serializer privasi -------------------------------------------------
// Tawaran (belum diterima): driver hanya lihat area umum, nama depan,
// koordinat jemput dibulatkan 3 desimal (~100 m). Nomor HP, nama lengkap,
// alamat persis & catatan pelanggan tidak keluar sebelum order diterima.
function firstNameOnly(name) {
  const first = String(name || '').trim().split(/\s+/)[0] || '';
  return /^(?:\+?62|0)8\d{6,}$/.test(first.replace(/[\s.\-]/g, ''))
    ? 'Pelanggan' : first;
}

function generalArea(address) {
  return scrubPhonesInText(String(address || ''))
    .replace(/\b(?:no|nomor|rt|rw)\.?\s*\d+(?:\s*\/\s*\d+)?/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
}

function round3(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Number(v.toFixed(3)) : null;
}

function driverNetOf(data) {
  // Snapshot komisi menang; tanpa snapshot, bersih = ongkir - komisi
  // (basis ongkir untuk semua layanan, total memuat nilai belanjaan).
  return commissionOfOrder(data || {}).netEarning;
}

// Jenis ringkas tahap 4 dari serviceType kanonis repo.
function serviceKindOf(serviceType) {
  if (serviceType === 'reangjastip') return 'jastip';
  if (serviceType === 'reangbelanja') return 'belanja';
  if (serviceType === 'reangexpress') return 'paket';
  return null;
}

const MAX_DELIVERY_CODE_ATTEMPTS = 5;

function deliveryCodeMatches(data, input) {
  const code = String(input || '').replace(/\D/g, '');
  if (!/^\d{6}$/.test(code) || !data.deliveryCodeHash || !data.deliveryCodeSalt) return false;
  const got = Buffer.from(
    crypto.createHash('sha256').update(`${data.deliveryCodeSalt}:${code}`).digest('hex'));
  const want = Buffer.from(String(data.deliveryCodeHash));
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

function serializeAvailableOrder(o) {
  const kind = serviceKindOf(o.serviceType);
  const base = {
    id: o.id,
    status: canonicalStatusOf(o),
    orderCode: o.orderCode || '',
    serviceType: o.serviceType || '',
    serviceName: o.serviceName || '',
    serviceKind: kind,
    pickupArea: generalArea(o.pickup?.address),
    dropoffArea: generalArea(o.dropoff?.address),
    pickupLat: round3(o.pickup?.lat),
    pickupLng: round3(o.pickup?.lng),
    distanceKm: Number(o.distanceKm || 0),
    pickupDistKm: o.pickupDistKm,
    deliveryFee: Number(o.deliveryFee || 0),
    driverNetEarning: driverNetOf(o),
    paymentMethod: o.paymentMethod || 'cash',
    createdAt: o.createdAt || null
  };
  if (kind) {
    // Tawaran tahap 4: hanya jenis layanan, area umum, jarak, ongkir
    // bersih, dan ringkasan (jumlah item / ukuran paket). Rincian
    // belanjaan, nama toko, alamat rinci, nama pelanggan, total/budget,
    // dan kode terima baru terlihat setelah order diterima (kode terima
    // tidak pernah). Tanpa nomor HP.
    if (kind === 'paket') {
      base.packageSize = o.packageSize || o.packageMeta?.packageSize || '';
      base.weightKg = Number(o.weightKg || o.packageMeta?.weightKg || o.packageMeta?.actualKg || 0);
    } else {
      base.itemCount = Number(o.itemCount ?? (Array.isArray(o.items) ? o.items.length : 0));
      // Talangan: driver perlu tahu batas belanjaan yang ditalangi
      // sebelum menerima. Bayar saat antar, belum lunas bukan penghalang.
      base.priceCap = priceCapOf(o);
      base.payOnDelivery = true;
      base.driverAdvance = true;
      base.estimatedTotalAmount = Number(o.estimatedTotalAmount ??
        (Number(o.deliveryFee || 0) + base.priceCap));
    }
    return base;
  }
  return {
    ...base,
    customerFirstName: firstNameOnly(o.customerName),
    // Driver makanan/mart/lapak perlu tahu dapur sudah siap atau belum
    // sebelum menerima; ini bukan data pribadi.
    ...(o.restoId ? { kitchenReady: Boolean(o.kitchenReady) } : {}),
    totalAmount: Number(o.totalAmount || 0)
  };
}

// Kunci yang tidak pernah boleh sampai ke HP driver, di level mana pun
// (termasuk nested customer/recipient/driver/stops/items): nomor HP /
// WhatsApp / telepon siapa pun, bukti bayar & foto struk apa pun, kode
// unik QRIS/transfer + nominal bayar berkode, kode terima paket beserta
// hash/salt/hitungan percobaannya, dan rahasia lain (hash/salt/token).
function isPrivateOrderKey(key) {
  const k = String(key || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!k) return false;
  if (['hp', 'wa', 'telp', 'telepon', 'phone', 'whatsapp', 'contact',
    'otp', 'pin', 'password', 'secret', 'token'].includes(k)) return true;
  if (k.includes('phone') || k.includes('whatsapp') || k.includes('telp') ||
      k.includes('telepon') || k.includes('telpon') || k.includes('nohp') ||
      k.includes('nomorhp') || k.includes('mobilenumber') ||
      k.includes('contactnumber') || k.includes('wanumber')) return true;
  // Bukti bayar / bukti serah terima / foto struk: semua variasi proof/bukti.
  if (k.includes('proof') || k.includes('bukti')) return true;
  if (k.includes('receiptphoto') || k.includes('receipturl') ||
      k.includes('paymentreceipt')) return true;
  // Kode unik & nominal bayar QRIS/transfer, termasuk kedaluwarsa/klaimnya.
  if (k.includes('uniquecode') || k.includes('payamount')) return true;
  if ((k.startsWith('qris') || k.startsWith('transfer')) &&
      (k.includes('code') || k.includes('amount') || k.includes('expir') ||
       k.includes('claim') || k.includes('hash'))) return true;
  // Kode terima/pengambilan: teks, hash, salt, percobaan, kunci, anomali.
  if (k.includes('deliverycode') || k.includes('recipientcode') ||
      k.includes('packagecode') || k.includes('pickupcode') ||
      k.includes('confirmationcode')) return true;
  if (k.includes('hash') || k.includes('salt')) return true;
  if (k.includes('password') || k.includes('secret') || k.includes('token')) return true;
  return false;
}

// Rekening tersamar untuk tampilan: ••••1234 (nomor penuh hanya di
// dokumen pencairan untuk diproses super admin, tidak keluar API).
function maskAccount(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  return d ? '••••' + d.slice(-4) : '';
}

// Nomor tersamar untuk tampilan bila perlu: 08xx••••1234.
function maskPhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('62')) d = '0' + d.slice(2);
  if (d.length < 8) return '';
  return d.slice(0, 2) + 'xx••••' + d.slice(-4);
}

// Catatan/alamat lama bisa saja menyelipkan nomor HP utuh; samarkan pola
// nomor seluler Indonesia di field teks bebas itu.
function scrubPhonesInText(text) {
  return String(text).replace(/(?:\+?62[\s.\-]?|0)8(?:[\s.\-]?\d){7,12}/g, (m) => maskPhone(m) || '08xx••••');
}
const PHONE_SCRUB_KEYS = new Set(['notes', 'customernotes', 'recipientnotes',
  'address', 'pickupaddress', 'dropoffaddress', 'reason', 'cancelreason',
  'substitutionrule', 'packagetype', 'customername', 'recipientname',
  'storename', 'name', 'placename', 'packagedescription']);

// Order aktif/riwayat milik driver ini: alamat & koordinat persis boleh
// (untuk navigasi), tapi nomor HP pelanggan/penerima/driver, bukti
// bayar, kode unik, dan kode terima tidak pernah dikirim ke HP driver.
// Nomor pelanggan/penerima hanya tersamar. Status yang dikirim selalu
// kanonis; orderStatus hanya turunan untuk UI, tidak disimpan.
function serializeOwnOrder(data, id) {
  const src = data || {};
  const clean = (v, key) => {
    if (Array.isArray(v)) return v.map((item) => clean(item, key));
    if (v && typeof v === 'object' && v.constructor === Object) {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (!isPrivateOrderKey(k)) out[k] = clean(val, k);
      }
      return out;
    }
    if (typeof v === 'string' &&
        PHONE_SCRUB_KEYS.has(String(key || '').toLowerCase())) {
      return scrubPhonesInText(v);
    }
    return v;
  };
  const out = clean(src);
  if (id) out.id = id;
  const canonical = canonicalStatusOf(src);
  if (canonical) {
    out.status = canonical;
    const legacy = typeof legacyOrderStatusOf === 'function'
      ? legacyOrderStatusOf(canonical, src) : '';
    if (legacy) out.orderStatus = legacy;
    else delete out.orderStatus;
  }
  // Kepemilikan dinormalkan ke driverId saja di respons.
  if (!out.driverId && src.driverUid) out.driverId = src.driverUid;
  delete out.driverUid;
  const customerMasked = maskPhone(
    src.customerPhone || src.customer?.phone || src.customer?.whatsapp);
  if (customerMasked) out.customerPhoneMasked = customerMasked;
  const recipientMasked = maskPhone(
    src.recipientPhone || src.recipient?.phone || src.recipient?.whatsapp);
  if (recipientMasked) out.recipientPhoneMasked = recipientMasked;
  if (isTalanganOrder(src)) {
    out.priceCap = priceCapOf(src);
    out.receiptStatus = src.receiptStatus || 'none';
    out.receiptTotal = src.receiptTotal ?? null;
    out.approvedReceiptTotal = src.approvedReceiptTotal ?? null;
    out.finalTotalAmount = finalTotalOf(src);
    out.provisionalFinalTotal = src.provisionalFinalTotal ?? null;
    out.payOnDelivery = true;
    out.driverAdvance = true;
    out.hasReceiptPhoto = Boolean(src.receiptPhotoHash);
  }
  return out;
}

// --- Komisi & penyelesaian ---------------------------------------------
// Snapshot komisi order (appCommissionAmount/driverNetEarning dari
// ride-fare saat order dibuat, basis ongkir) menang. Order lama tanpa
// snapshot: 15% (atau appCommissionPercent bila ada) dari ongkir —
// BUKAN dari total, karena total makanan/mart/talangan memuat nilai
// belanjaan yang bukan penghasilan driver.
function commissionOfOrder(data) {
  const base = Number(data?.deliveryFee || 0) > 0
    ? Number(data.deliveryFee)
    : Number(data?.totalAmount || 0);
  const snapCommission = data?.appCommissionAmount;
  const snapNet = data?.driverNetEarning;
  if (snapCommission !== undefined && snapCommission !== null &&
      snapNet !== undefined && snapNet !== null &&
      Number.isFinite(Number(snapCommission)) &&
      Number.isFinite(Number(snapNet))) {
    return { base, commission: Number(snapCommission), netEarning: Number(snapNet) };
  }
  const pctRaw = Number(data?.appCommissionPercent);
  const pct = Number.isFinite(pctRaw) && pctRaw >= 0 && pctRaw <= 100
    ? pctRaw : 15;
  if (snapCommission !== undefined && snapCommission !== null &&
      Number.isFinite(Number(snapCommission))) {
    const commission = Number(snapCommission);
    return { base, commission, netEarning: Math.max(0, base - commission) };
  }
  const commission = Math.round(base * pct / 100);
  return { base, commission, netEarning: Math.max(0, base - commission) };
}

// Dapur/lapak: order dari resto/lapak (restoId ada) tidak boleh diantar
// atau diselesaikan sebelum kitchenReady. Order lama tanpa restoId
// (katalog contoh / jalur lama) tidak terpengaruh.
function needsKitchenReady(data) {
  if (!data || !data.restoId || data.kitchenReady) return false;
  if (isTalanganOrder(data)) return false;
  const svc = String(data.serviceType || '').toLowerCase();
  if (['reangbike', 'reangcar', 'reangexpress', 'reangride'].includes(svc)) {
    return false;
  }
  return true;
}

// Guard transisi: status tidak boleh loncat / mundur / diulang.
//   jastip/belanja: diterima -> sampai toko -> belanja -> antar -> selesai
//   paket berkode terima: diterima -> paket diambil -> antar -> selesai
//   ride & makanan/mart: jalur lama persis.
function transitionsFor(data) {
  const kind = serviceKindOf(data.serviceType);
  if (kind === 'jastip' || kind === 'belanja') {
    return {
      driver_assigned: ['driver_arrived'],
      driver_arrived: ['shopping_in_progress'],
      shopping_in_progress: ['on_the_way'],
      on_the_way: ['completed']
    };
  }
  if (kind === 'paket' && data.deliveryCodeHash) {
    return {
      driver_assigned: ['picked_up'],
      // Order yang terlanjur di tahap lama tetap bisa lanjut,
      // kode terima tetap wajib saat menyelesaikan.
      driver_arrived: ['on_the_way'],
      shopping_in_progress: ['on_the_way'],
      picked_up: ['on_the_way'],
      on_the_way: ['completed']
    };
  }
  if (kind === 'paket') {
    return {
      shopping_in_progress: ['on_the_way'],
      driver_assigned: ['driver_arrived'],
      driver_arrived: ['on_the_way'],
      on_the_way: ['completed']
    };
  }
  return {
    driver_assigned: ['driver_arrived'],
    driver_arrived: ['on_the_way'],
    on_the_way: ['completed']
  };
}

/**
 * Penyelesaian uang resto/lapak saat order selesai (keputusan Yuti:
 * komisi menu resto 15%, Lapak UMKM 8%, dari subtotal menu).
 *
 * Alur tunai yang ada: pelanggan membayar total tunai ke driver saat
 * antar, dan nilai menu adalah uang resto/lapak yang diserahkan driver
 * ke mitra (tidak ada langkah serah tunai terpisah yang tercatat di
 * sistem). Karena uang menu tunai sudah di tangan mitra, saldo
 * resto/lapak TIDAK dikredit untuk tunai; komisinya dicatat sebagai
 * utang komisi (storeCommissionDue di order + commissionDueBalance di
 * profil) supaya bisa ditagih/dipotong dari saldo non-tunai berikutnya.
 * Non-tunai lunas: saldo resto/lapak dikredit BERSIH (subtotal -
 * komisi), sekali saja, dalam transaksi penyelesaian yang sama dengan
 * kredit driver. Diskon kupon ditanggung platform (discountBearer),
 * jadi basisnya subtotal menu sebelum diskon.
 *
 * storeProfile = dokumen resto_profiles (boleh null bila profil hilang;
 * penyelesaian tetap tercatat di order dan ditandai menunggu, uang
 * tidak dikredit ke dokumen yang tidak ada).
 * Mengembalikan null bila order bukan order resto/lapak ber-menu,
 * atau penyelesaian toko sudah pernah tercatat (sekali saja).
 */
function storeSettlementOf(data, storeProfile) {
  const o = data || {};
  if (!o.restoId || isTalanganOrder(o)) return null;
  const svc = String(o.serviceType || '').toLowerCase();
  if (svc && !['reangfood', 'reangmart'].includes(svc)) return null;
  const subtotal = Math.round(Number(o.itemsSubtotal || 0));
  if (!(subtotal > 0)) return null;
  if (o.settledAt || o.storeSettledAt || o.storeCreditedAt) return null;
  const profile = storeProfile || null;
  const isLapak = (profile && profile.storeType === 'lapak_umkm') ||
    o.storeType === 'lapak_umkm' || o.isLapakUmkm === true;
  // Snapshot persen saat order dibuat menang; lalu persen profil
  // (super admin bisa mengubah komisi lapak); bawaan resto 15/lapak 8.
  const snapPct = Number(o.storeCommissionPercent);
  const profilePct = profile ? Number(profile.commissionPercent) : NaN;
  const pct = Number.isFinite(snapPct) && snapPct >= 0 && snapPct <= 30
    ? snapPct
    : (Number.isFinite(profilePct) && profilePct >= 0 && profilePct <= 30
      ? profilePct : (isLapak ? 8 : 15));
  const commissionAmount = Math.round(subtotal * pct / 100);
  return {
    restoId: String(o.restoId),
    isLapak,
    subtotal,
    percent: pct,
    commissionAmount,
    netAmount: Math.max(0, subtotal - commissionAmount),
    profileExists: Boolean(profile)
  };
}

/**
 * Patch penyelesaian order (dipakai update_status completed dan
 * confirm_cash_received, selalu di dalam transaksi pemanggil supaya
 * selesai + kredit dompet/saldo toko atomik dan hanya sekali).
 *
 * Tunai (termasuk talangan & non-talangan): uang sudah di tangan driver,
 * TIDAK mengkredit walletBalance/cashBalance/creditBalance apa pun;
 * paymentStatus cash_received dan komisi tunai tercatat sebagai
 * cashCommissionDue (+ cashCommissionRecordedAt) di order.
 * Non-tunai lunas (paid_verified): kredit dompet sekali saja, dijaga
 * walletCredited di transaksi yang sama. Non-tunai belum lunas ditolak
 * pemanggil, kecuali talangan bayar saat antar (selesai dulu, kredit
 * driver menyusul saat lunas lewat qris-claim/qris-verify yang menjaga
 * walletCredited yang sama).
 *
 * Mengembalikan { updates, credit, commission, netEarning, cashAmount,
 * store } — credit > 0 berarti pemanggil wajib mengkredit
 * users.walletBalance sebesar itu di transaksi yang sama; store
 * (bila ada) berarti pemanggil wajib menerapkan store.balanceCredit /
 * store.commissionDue ke resto_profiles/{store.restoId} di transaksi
 * yang sama.
 */
function buildCompletionUpdates(data, uid, storeProfile) {
  const { commission, netEarning } = commissionOfOrder(data);
  const method = String(data.paymentMethod || 'cash').toLowerCase();
  const isCash = method === 'cash';
  const updates = {
    ...statusPatch('completed', FieldValue, data),
    driverId: uid,
    appCommissionAmount: commission,
    driverNetEarning: netEarning,
    completedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  };
  if (data.deliveryCodeHash) {
    // Kode sudah terpakai: hapus teks kode dari order.
    updates.deliveryCode = FieldValue.delete();
    updates.deliveryCodeVerifiedAt = FieldValue.serverTimestamp();
  }
  let cashAmount = null;
  if (isTalanganOrder(data)) {
    const finalTotal = finalTotalOf(data);
    updates.totalAmount = finalTotal;
    updates.finalGrandTotal = finalTotal;
    updates.finalTotalAmount = finalTotal;
    cashAmount = finalTotal;
  } else {
    cashAmount = Number(data.finalGrandTotal || data.totalAmount || 0);
  }
  let credit = 0;
  if (isCash) {
    updates.paymentStatus = 'cash_received';
    updates.cashConfirmedAt = data.cashConfirmedAt ||
      FieldValue.serverTimestamp();
    updates.cashConfirmedAmount = cashAmount;
    updates.cashCommissionDue = commission;
    if (!data.cashCommissionRecordedAt) {
      updates.cashCommissionRecordedAt = FieldValue.serverTimestamp();
    }
  } else if (data.paymentStatus === 'paid_verified' && !data.walletCredited) {
    // Talangan: ongkir bersih + penggantian talangan struk; komisi
    // hanya dari ongkir. Selain itu: penghasilan bersih driver.
    credit = isTalanganOrder(data)
      ? walletCreditAmountOf({ ...data, driverNetEarning: netEarning })
      : netEarning;
    if (credit > 0) {
      updates.walletCredited = true;
      updates.walletCreditedAmount = credit;
      updates.walletCreditedAt = FieldValue.serverTimestamp();
      updates.walletCreditPending = false;
    } else {
      credit = 0;
    }
  } else if (!isCash && isTalanganOrder(data) &&
      data.paymentStatus !== 'paid_verified' && !data.walletCredited) {
    // Talangan bayar saat antar boleh selesai sebelum QRIS/transfer
    // lunas; kredit driver ditandai menunggu dan dibayar sekali saat
    // lunas (qris-claim/qris-verify memeriksa walletCredited).
    updates.walletCreditPending = true;
    updates.walletCreditPendingAmount =
      walletCreditAmountOf({ ...data, driverNetEarning: netEarning });
  }

  // Penyelesaian resto/lapak: sekali saja, di patch yang sama.
  let store = null;
  const settlement = storeSettlementOf(data, storeProfile);
  if (settlement) {
    updates.storeSubtotalAmount = settlement.subtotal;
    updates.storeCommissionPercent = settlement.percent;
    updates.storeCommissionAmount = settlement.commissionAmount;
    updates.storeNetAmount = settlement.netAmount;
    updates.settledAt = FieldValue.serverTimestamp();
    store = { ...settlement, balanceCredit: 0, commissionDue: 0 };
    if (isCash) {
      // Uang menu tunai sudah di tangan mitra lewat driver: jangan
      // kredit saldo, catat komisi terutang.
      updates.storeSettlementStatus = 'cash_commission_due';
      updates.storeCommissionDue = settlement.commissionAmount;
      updates.storeCashReceivedByStore = settlement.subtotal;
      store.commissionDue = settlement.profileExists
        ? settlement.commissionAmount : 0;
      if (!settlement.profileExists) {
        updates.storeSettlementStatus = 'cash_commission_due_profile_missing';
      }
    } else if (data.paymentStatus === 'paid_verified') {
      updates.storeSettlementStatus = settlement.profileExists
        ? 'credited' : 'credit_pending_profile_missing';
      updates.storeCreditedAmount = settlement.profileExists
        ? settlement.netAmount : 0;
      if (settlement.profileExists) {
        updates.storeCreditedAt = FieldValue.serverTimestamp();
        store.balanceCredit = settlement.netAmount;
      }
    } else {
      // Non-tunai belum lunas tidak sampai sini untuk food/mart
      // (pemanggil menolak); bila tetap terjadi, jangan kredit apa pun.
      updates.storeSettlementStatus = 'awaiting_payment';
      delete updates.settledAt;
      store = null;
    }
  }
  return { updates, credit, commission, netEarning, cashAmount, store };
}

/** Terapkan penyelesaian toko ke profil di transaksi pemanggil. */
function applyStoreSettlement(tx, store) {
  if (!store || (!store.balanceCredit && !store.commissionDue)) return;
  const patch = { updatedAt: FieldValue.serverTimestamp() };
  if (store.balanceCredit > 0) {
    patch.balance = FieldValue.increment(store.balanceCredit);
  }
  if (store.commissionDue > 0) {
    patch.commissionDueBalance = FieldValue.increment(store.commissionDue);
  }
  tx.update(db.collection('resto_profiles').doc(store.restoId), patch);
}

// Semua order milik driver ini dari field baru maupun lama, tanpa
// menyaring status di query (status lama bisa tidak sinkron; penyaringan
// memakai canonicalStatusOf di kode).
async function fetchOwnOrders(uid, limit) {
  const [byId, byUid] = await Promise.all([
    db.collection('orders').where('driverId', '==', uid).limit(limit).get(),
    db.collection('orders').where('driverUid', '==', uid).limit(limit).get()
  ]);
  const seen = new Map();
  for (const snap of [byId, byUid]) {
    snap.forEach((d) => { if (!seen.has(d.id)) seen.set(d.id, d); });
  }
  return [...seen.values()];
}

function orderTimeMs(data) {
  const v = data?.completedAt || data?.updatedAt || data?.createdAt;
  if (!v) return 0;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (v._seconds != null) return Number(v._seconds) * 1000;
  if (v.seconds != null) return Number(v.seconds) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? 0 : t;
}

module.exports = async function handler(req, res) {
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;

  const { uid, user } = authCtx;
  if (user.role !== 'driver' && user.role !== 'super_admin') {
    return sendError(res, 'Akses ditolak. Akun Anda bukan Mitra Driver.', 403, 'FORBIDDEN');
  }

  try {
    if (req.method === 'GET') {
      const ownDocs = await fetchOwnOrders(uid, 100);
      const activeDocs = ownDocs
        .filter(d => ACTIVE_STATUSES.includes(canonicalStatusOf(d.data())))
        .sort((a, b) => orderTimeMs(b.data()) - orderTimeMs(a.data()));
      const activeOrder = activeDocs.length
        ? serializeOwnOrder(activeDocs[0].data(), activeDocs[0].id)
        : null;

      let availableOrders = [];
      if (user.isOnline && !activeOrder) {
        // Order lama yang diterima resto bisa hanya orderStatus-nya yang
        // SEARCHING_DRIVER (status masih waiting_resto); ambil keduanya
        // lalu saring status kanonisnya.
        const [openByStatus, openByLegacy] = await Promise.all([
          db.collection('orders')
            .where('status', '==', 'searching_driver').limit(30).get(),
          db.collection('orders')
            .where('orderStatus', '==', 'SEARCHING_DRIVER').limit(30).get()
        ]);
        const openSeen = new Map();
        for (const snap of [openByStatus, openByLegacy]) {
          snap.forEach(d => { if (!openSeen.has(d.id)) openSeen.set(d.id, d); });
        }

        const dLat = Number(user.lastLat || -6.3275);
        const dLng = Number(user.lastLng || 108.3249);
        const skippedIds = Array.isArray(user.skippedOrderIds) ? user.skippedOrderIds : [];

        availableOrders = [...openSeen.values()]
          .map(doc => {
            const data = doc.data();
            const pickupDistKm = calcDistanceKm(dLat, dLng, data.pickup?.lat, data.pickup?.lng);
            return { id: doc.id, ...data, pickupDistKm };
          })
          .filter(o => canonicalStatusOf(o) === 'searching_driver')
          .filter(o => !skippedIds.includes(o.id) && !o.driverId && !o.driverUid)
          .filter(o => isTalanganOrder(o) || !(o.paymentMethod === 'transfer' && o.paymentStatus !== 'paid_verified'))
          .filter(o => isVehicleMatch(vehicleOf(user), o.serviceType))
          .filter(o => o.pickupDistKm <= 15)
          .sort((a, b) => a.pickupDistKm - b.pickupDistKm)
          .map(serializeAvailableOrder);
      }

      const historyDocs = ownDocs
        .filter(d => ['completed', 'cancelled'].includes(canonicalStatusOf(d.data())))
        .sort((a, b) => orderTimeMs(b.data()) - orderTimeMs(a.data()))
        .slice(0, 40);

      let totalCompleted = 0;
      let totalGrossFare = 0;
      let totalNetEarnings = 0;
      let totalCommission = 0;
      let cashCollected = 0;
      let qrisCollected = 0;
      const historyOrders = [];

      historyDocs.forEach(d => {
        const data = { id: d.id, ...d.data() };
        historyOrders.push(serializeOwnOrder(d.data(), d.id));
        if (canonicalStatusOf(data) === 'completed') {
          totalCompleted += 1;
          const fare = Number(finalTotalOf(data) ?? data.totalAmount ?? 0);
          const { commission, netEarning } = commissionOfOrder(data);
          const net = isTalanganOrder(data)
            ? walletCreditAmountOf({ ...data, driverNetEarning: netEarning })
            : netEarning;
          totalGrossFare += fare;
          totalCommission += commission;
          totalNetEarnings += net;
          if (['qris', 'transfer'].includes(data.paymentMethod || 'cash')) {
            qrisCollected += Number(data.walletCreditedAmount ?? net);
          } else {
            // Tunai talangan: driver menerima total akhir (ongkir+struk).
            cashCollected += isTalanganOrder(data) ? fare : net;
          }
        }
      });

      const cashoutSnap = await db.collection('driver_cashouts')
        .where('driverId', '==', uid)
        .limit(15)
        .get();
      const cashouts = cashoutSnap.docs.map(d => {
        const { bankAccountNumber, ...rest } = d.data() || {};
        return { id: d.id, ...rest,
          bankAccountMasked: maskAccount(bankAccountNumber) };
      });

      return sendSuccess(res, {
        driver: {
          uid,
          name: user.name || '',
          email: user.email || '',
          photoUrl: user.photoUrl || '',
          phone: user.phone || '',
          address: user.address || '',
          isOnline: Boolean(user.isOnline),
          autoBid: Boolean(user.autoBid),
          accountStatus: user.status || 'active',
          verificationStatus: user.verificationStatus || 'verified',
          vehicleType: user.vehicleType || '',
          vehicleBrand: user.vehicleBrand || '',
          plateNumber: user.plateNumber || '',
          bankName: user.bankName || '',
          bankAccountMasked: maskAccount(user.bankAccountNumber),
          bankAccountName: user.bankAccountName || '',
          hasKtp: Boolean(user.ktpPhotoUrl),
          hasSim: Boolean(user.simPhotoUrl),
          hasStnk: Boolean(user.stnkPhotoUrl),
          rating: user.rating || '5.0',
          walletBalance: Number(user.walletBalance ?? qrisCollected)
        },
        activeOrder,
        availableOrders,
        historyOrders,
        cashouts,
        stats: {
          totalCompleted,
          totalGrossFare,
          totalEarnings: totalNetEarnings,
          totalCommission,
          cashCollected,
          qrisCollected
        }
      });
    }

    if (req.method === 'POST') {
      const {
        action,
        orderId,
        isOnline,
        autoBid,
        lat,
        lng,
        stopIndex,
        actualSpentAmount,
        receiptPhotoUrl,
        proofPhotoUrl,
        extraAmount,
        extraReason,
        extraPhotoUrl
      } = req.body || {};

      if (action === 'toggle_online') {
        if (Boolean(isOnline) && !isDriverVerified(user)) {
          return sendError(res, 'Akun driver Anda belum terverifikasi super admin. Hubungi Admin Operasional Indramayu.', 403, 'DRIVER_NOT_VERIFIED');
        }
        if (user.status === 'suspended') {
          return sendError(res, 'Akun driver Anda sedang ditangguhkan oleh Admin.', 403, 'DRIVER_SUSPENDED');
        }
        const updateObj = {
          isOnline: Boolean(isOnline),
          updatedAt: FieldValue.serverTimestamp()
        };
        if (lat && lng) {
          updateObj.lastLat = Number(lat);
          updateObj.lastLng = Number(lng);
        }
        await db.collection('users').doc(uid).update(updateObj);
        const drvUpdate = {
          isOnline: Boolean(isOnline),
          updatedAt: FieldValue.serverTimestamp(),
          ...(lat && lng ? {
            lat: Number(lat),
            lng: Number(lng),
            lastLat: Number(lat),
            lastLng: Number(lng)
          } : {})
        };
        const numLat = Number(lat);
        const numLng = Number(lng);
        if (Number.isFinite(numLat) && Number.isFinite(numLng) && numLat !== 0 && numLng !== 0) {
          drvUpdate.lat = numLat;
          drvUpdate.lng = numLng;
        } else if (Boolean(isOnline)) {
          drvUpdate.lat = -6.3275;
          drvUpdate.lng = 108.3249;
        }
        await db.collection('driver_profiles').doc(uid).set(drvUpdate, { merge: true });
        if (Boolean(user.isOnline) !== Boolean(isOnline)) {
          await logActivity(authCtx, Boolean(isOnline) ? 'driver_online' : 'driver_offline',
            Boolean(isOnline) ? 'Mulai online, siap menerima order.' : 'Berhenti online (offline).',
            { targetType: 'user', targetId: uid });
        }
        return sendSuccess(res, { isOnline: Boolean(isOnline) });
      }

      if (action === 'toggle_autobid') {
        await db.collection('users').doc(uid).update({
          autoBid: Boolean(autoBid),
          updatedAt: FieldValue.serverTimestamp()
        });
        return sendSuccess(res, { autoBid: Boolean(autoBid) });
      }

      if (action === 'request_cashout') {
        // Saldo dipotong SEKALI saat pengajuan, di transaksi yang sama
        // dengan pembuatan antrean driver_cashouts (diproses super
        // admin di admin/finance; ditolak = kembali ke dompet).
        // Kunci idempotensi klien (bila ada) membuat kirim ulang tidak
        // memotong dua kali.
        const amount = Math.round(Number(req.body.amount || 0));
        if (!Number.isFinite(amount) || amount < 20000) {
          return sendError(res, 'Minimal pencairan saldo adalah Rp 20.000.', 400, 'MIN_CASHOUT');
        }
        if (!user.bankName || !user.bankAccountNumber) {
          return sendError(res, 'Rekening pencairan belum didaftarkan oleh Admin. Hubungi Admin Operasional.', 400, 'BANK_REQUIRED');
        }
        const idemKey = String(req.body.idempotencyKey || '')
          .replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
        const coId = idemKey
          ? 'co_' + crypto.createHash('sha256')
            .update(uid + ':' + idemKey).digest('hex').slice(0, 40)
          : null;
        let cashoutResult;
        await db.runTransaction(async (tx) => {
          const uRef = db.collection('users').doc(uid);
          const coRef = coId
            ? db.collection('driver_cashouts').doc(coId)
            : db.collection('driver_cashouts').doc();
          const uSnap = await tx.get(uRef);
          if (coId) {
            const existing = await tx.get(coRef);
            if (existing.exists) {
              const prev = existing.data() || {};
              if (prev.driverId !== uid) throw new Error('INSUFFICIENT_BALANCE');
              cashoutResult = { id: coId, amount: Number(prev.amount || 0),
                status: prev.status || 'pending', duplicate: true };
              return;
            }
          }
          const bal = Number(uSnap.data()?.walletBalance || 0);
          if (amount > bal) throw new Error('INSUFFICIENT_BALANCE');

          tx.update(uRef, { walletBalance: bal - amount,
            updatedAt: FieldValue.serverTimestamp() });
          tx.set(coRef, {
            driverId: uid,
            driverName: user.name || 'Mitra Driver',
            amount,
            bankName: user.bankName,
            bankAccountNumber: user.bankAccountNumber,
            bankAccountName: user.bankAccountName || user.name || '-',
            status: 'pending',
            createdAt: FieldValue.serverTimestamp()
          });
          cashoutResult = { id: coRef.id, amount, status: 'pending',
            duplicate: false };
        });

        if (!cashoutResult.duplicate) {
          await logActivity(authCtx, 'cashout_requested',
            `Mengajukan pencairan saldo ${rupiah(amount)}.`,
            { targetType: 'cashout', targetId: cashoutResult.id, metadata: { amount } });
        }
        return sendSuccess(res, { requested: true, ...cashoutResult,
          bankAccountMasked: maskAccount(user.bankAccountNumber) });
      }

      if (action === 'ping_location') {
        if (lat && lng) {
          const nLat = Number(lat);
          const nLng = Number(lng);
          if (!Number.isFinite(nLat) || !Number.isFinite(nLng) ||
              nLat < -90 || nLat > 90 || nLng < -180 || nLng > 180) {
            return sendError(res, 'Koordinat lokasi tidak valid.', 400, 'INVALID_COORD');
          }
          let pingOrderRef = null;
          if (orderId) {
            const pingSnap = await db.collection('orders').doc(orderId).get();
            if (!pingSnap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
            if (!ownsOrder(pingSnap.data(), uid)) {
              return sendError(res, 'Bukan pesanan Anda.', 403, 'FORBIDDEN');
            }
            pingOrderRef = pingSnap.ref;
          }
          await db.collection('users').doc(uid).update({
            lastLat: nLat,
            lastLng: nLng,
            lastLocationAt: FieldValue.serverTimestamp()
          });
          await db.collection('driver_profiles').doc(uid).set({
            lat: nLat,
            lng: nLng,
            lastLat: nLat,
            lastLng: nLng,
            updatedAt: FieldValue.serverTimestamp()
          }, { merge: true });
          if (pingOrderRef) {
            await pingOrderRef.update({ driverLat: nLat, driverLng: nLng });
          }
        }
        return sendSuccess(res, { updated: true });
      }

      if (!orderId) {
        return sendError(res, 'ID pesanan wajib disertakan.', 400, 'BAD_REQUEST');
      }

      if (action === 'skip_order') {
        await db.collection('users').doc(uid).update({
          skippedOrderIds: FieldValue.arrayUnion(orderId)
        });
        await logActivity(authCtx, 'order_skipped', 'Melewati tawaran order.',
          { targetType: 'order', targetId: orderId });
        return sendSuccess(res, { skipped: orderId });
      }

      const orderRef = db.collection('orders').doc(orderId);

      if (action === 'accept') {
        if (!isDriverVerified(user)) {
          return sendError(res, 'Akun driver Anda belum terverifikasi super admin.', 403, 'DRIVER_NOT_VERIFIED');
        }
        if (!user.isOnline) {
          return sendError(res, 'Aktifkan status Online terlebih dahulu sebelum mengambil order.', 400, 'DRIVER_OFFLINE');
        }
        // Sibuk: order aktif dari driverId maupun driverUid lama, status
        // kanonis (tidak sinkron pun terbaca).
        const ownDocs = await fetchOwnOrders(uid, 50);
        if (ownDocs.some(d => ACTIVE_STATUSES.includes(canonicalStatusOf(d.data())))) {
          return sendError(res, 'Selesaikan order aktif Anda terlebih dahulu.', 400, 'DRIVER_BUSY');
        }

        const acceptedData = await db.runTransaction(async (tx) => {
          const snap = await tx.get(orderRef);
          if (!snap.exists) throw new Error('ORDER_NOT_FOUND');
          const data = snap.data();

          // Sudah ada driver (field baru atau lama) = sudah diambil,
          // apa pun status tertulisnya.
          if (data.driverId || data.driverUid) {
            throw new Error('ORDER_ALREADY_TAKEN');
          }
          if (canonicalStatusOf(data) !== 'searching_driver') {
            throw new Error('ORDER_NOT_AVAILABLE');
          }
          // Talangan jastip/belanja dibayar saat antar: driver boleh
          // menerima & mengantar tanpa lunas awal. Layanan lain tetap:
          // transfer belum lunas tidak boleh diambil.
          if (!isTalanganOrder(data) && data.paymentMethod === 'transfer' &&
              data.paymentStatus !== 'paid_verified') {
            throw new Error('TRANSFER_NOT_VERIFIED');
          }
          if (!isVehicleMatch(vehicleOf(user), data.serviceType)) {
            throw new Error('VEHICLE_MISMATCH');
          }

          // Semua layanan mulai dari driver_assigned (= diterima), lalu
          // tahap berikutnya per layanan di update_status. Hanya
          // driverId yang ditulis; driverUid/driverPhone/orderStatus
          // lama dihapus (statusPatch menghapus dua yang terakhir).
          const updates = {
            ...statusPatch('driver_assigned', FieldValue, data),
            driverId: uid,
            driverName: user.name || 'Mitra Driver ReangJek',
            // Nomor HP driver tidak disimpan di order (chat dalam aplikasi saja).
            driverPhone: FieldValue.delete(),
            driverRating: user.rating ?? '5.0',
            driverPlate: user.plateNumber || '-',
            driverVehicle: vehicleOf(user) || 'Motor',
            driverLat: Number(user.lastLat || -6.3275),
            driverLng: Number(user.lastLng || 108.3249),
            acceptedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          };
          tx.update(orderRef, updates);
          return { id: snap.id, ...data, ...updates };
        });

        await logActivity(authCtx, 'order_accepted',
          `Menerima order ${acceptedData.orderCode || orderId}.`,
          { targetType: 'order', targetId: orderId, metadata: { orderCode: acceptedData.orderCode || '', serviceType: acceptedData.serviceType || '' } });
        return sendSuccess(res, { order: serializeOwnOrder(acceptedData, acceptedData.id) });
      }

      if (action === 'add_extra_fee') {
        const feeVal = Math.round(Number(extraAmount || 0));
        const reason = String(extraReason || '').trim().slice(0, 150);
        if (!Number.isFinite(feeVal) || feeVal <= 0 || reason.length < 3) {
          return sendError(res, 'Nominal & keterangan biaya tambahan wajib diisi.', 400, 'INVALID_EXTRA_FEE');
        }
        if (feeVal > MAX_EXTRA_FEE_PER_ADD) {
          return sendError(res, `Biaya tambahan sekali tambah maksimal ${rupiah(MAX_EXTRA_FEE_PER_ADD)}. Hubungi admin bila lebih.`, 400, 'EXTRA_FEE_TOO_LARGE');
        }
        const photoUrl = typeof extraPhotoUrl === 'string' &&
          /^https?:\/\//.test(extraPhotoUrl) && extraPhotoUrl.length <= 500
          ? extraPhotoUrl : null;
        let result;
        try {
          result = await db.runTransaction(async (tx) => {
            const snap = await tx.get(orderRef);
            if (!snap.exists) throw new Error('ORDER_NOT_FOUND');
            const data = snap.data();
            if (!ownsOrder(data, uid)) throw new Error('NOT_OWN_ORDER');
            if (isTalanganOrder(data)) throw new Error('EXTRA_FEE_NOT_ALLOWED');
            // Hanya saat order masih aktif berjalan, bukan sebelum
            // diterima / sesudah selesai / batal.
            if (!ACTIVE_STATUSES.includes(canonicalStatusOf(data))) {
              throw new Error('EXTRA_FEE_STATUS');
            }
            const currentExtras = Array.isArray(data.extraFees) ? [...data.extraFees] : [];
            const prevTotal = currentExtras.reduce(
              (s, e) => s + Number(e.amount || 0), 0);
            const totalExtra = prevTotal + feeVal;
            if (totalExtra > MAX_EXTRA_FEE_TOTAL) {
              throw new Error('EXTRA_FEE_TOTAL_TOO_LARGE');
            }
            currentExtras.push({
              amount: feeVal,
              reason,
              photoUrl,
              addedAt: new Date().toISOString()
            });
            const baseGrand = Number(data.finalGrandTotal || data.totalAmount || 0) -
              Number(data.extraFeeTotal || 0);
            tx.update(orderRef, {
              // Sekalian migrasi kepemilikan lama + status kanonis.
              ...statusPatch(canonicalStatusOf(data), FieldValue, data),
              driverId: uid,
              extraFees: currentExtras,
              extraFeeTotal: totalExtra,
              finalGrandTotal: baseGrand + totalExtra,
              updatedAt: FieldValue.serverTimestamp()
            });
            return { data, totalExtra };
          });
        } catch (e) {
          const map = {
            ORDER_NOT_FOUND: ['Pesanan tidak ditemukan.', 404, 'NOT_FOUND'],
            NOT_OWN_ORDER: ['Bukan pesanan Anda.', 403, 'FORBIDDEN'],
            EXTRA_FEE_NOT_ALLOWED: ['Total akhir talangan = ongkir + struk disetujui, tidak ada biaya tambahan.', 400, 'EXTRA_FEE_NOT_ALLOWED'],
            EXTRA_FEE_STATUS: ['Biaya tambahan hanya bisa saat order sedang berjalan.', 400, 'EXTRA_FEE_STATUS'],
            EXTRA_FEE_TOTAL_TOO_LARGE: [`Total biaya tambahan maksimal ${rupiah(MAX_EXTRA_FEE_TOTAL)}. Hubungi admin bila lebih.`, 400, 'EXTRA_FEE_TOO_LARGE']
          };
          const m = map[e.message];
          if (m) return sendError(res, m[0], m[1], m[2]);
          throw e;
        }

        await logActivity(authCtx, 'extra_fee_added',
          `Menambah biaya tambahan ${rupiah(feeVal)} pada order ${result.data.orderCode || orderId}.`,
          { targetType: 'order', targetId: orderId, metadata: { amount: feeVal } });
        return sendSuccess(res, { totalExtra: result.totalExtra });
      }

      if (action === 'confirm_jastip_stop') {
        const snap = await orderRef.get();
        if (!snap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
        const data = snap.data();
        if (!ownsOrder(data, uid)) return sendError(res, 'Bukan pesanan Anda.', 403, 'FORBIDDEN');
        if (isTalanganOrder(data)) {
          // Jalur lama menyimpan foto struk di order & melewati
          // persetujuan pelanggan; talangan wajib lewat driver/receipt.
          return sendError(res, 'Unggah struk lewat menu struk (driver/receipt) agar disetujui pelanggan bila melebihi batas.', 400, 'USE_RECEIPT_ENDPOINT');
        }

        if (canonicalStatusOf(data) !== 'shopping_in_progress') {
          return sendError(res, 'Konfirmasi belanja hanya bisa saat tahap belanja.', 400, 'STATUS_SKIP');
        }
        const idx = Number(stopIndex);
        const spent = Number(actualSpentAmount);
        if (Number.isNaN(spent) || spent < 0) {
          return sendError(res, 'Nominal belanja riil wajib diisi dengan angka valid.', 400, 'INVALID_AMOUNT');
        }
        if (!receiptPhotoUrl) {
          return sendError(res, 'Foto struk/nota wajib diunggah sebelum lanjut.', 400, 'RECEIPT_REQUIRED');
        }

        const stops = Array.isArray(data.stops) ? [...data.stops] : [];
        if (!stops[idx]) {
          return sendError(res, 'Data pemberhentian toko tidak ditemukan.', 400, 'INVALID_STOP');
        }

        stops[idx] = {
          ...stops[idx],
          actualSpentAmount: spent,
          receiptPhotoUrl,
          receiptVerified: true,
          status: 'completed',
          completedAt: new Date().toISOString()
        };

        if (stops[idx + 1]) {
          stops[idx + 1] = { ...stops[idx + 1], status: 'in_progress' };
        }

        const allDone = stops.every(st => st.status === 'completed');
        const actualGoodsTotal = stops.reduce((sum, st) => sum + Number(st.actualSpentAmount || 0), 0);
        const deliveryFee = Number(data.deliveryFee || data.totalAmount || 0);
        const extraTotal = Number(data.extraFeeTotal || 0);
        const finalGrandTotal = actualGoodsTotal + deliveryFee + extraTotal;

        const updates = {
          ...statusPatch(allDone ? 'on_the_way' : 'shopping_in_progress',
            FieldValue, data),
          driverId: uid,
          stops,
          actualGoodsAmount: actualGoodsTotal,
          finalGrandTotal,
          priceStatus: allDone ? 'confirmed_by_driver' : 'partial_receipt_uploaded',
          updatedAt: FieldValue.serverTimestamp()
        };

        await orderRef.update(updates);
        await logActivity(authCtx, 'jastip_stop_confirmed',
          `Mengonfirmasi belanja titipan ${rupiah(spent)} pada order ${data.orderCode || orderId}.`,
          { targetType: 'order', targetId: orderId, metadata: { amount: spent } });
        return sendSuccess(res, { order: serializeOwnOrder({ ...data, ...updates }, snap.id) });
      }

      if (action === 'confirm_cash_received') {
        // Tunai talangan: driver mengonfirmasi sudah menerima uang
        // sebesar total akhir saat antar; baru order selesai.
        // Tidak ada kredit dompet (uang sudah di tangan driver),
        // komisi tunai tercatat di order lewat buildCompletionUpdates.
        const amount = req.body.amount !== undefined && req.body.amount !== null
          ? Math.round(Number(req.body.amount)) : null;
        let result;
        try {
          result = await db.runTransaction(async (tx) => {
            const snap = await tx.get(orderRef);
            if (!snap.exists) throw new Error('ORDER_NOT_FOUND');
            const data = snap.data();
            if (!ownsOrder(data, uid)) throw new Error('NOT_OWN_ORDER');
            if (!isTalanganOrder(data) || (data.paymentMethod || 'cash') !== 'cash') {
              throw new Error('NOT_CASH_TALANGAN');
            }
            // Hanya sekali, dari tahap antar; selesai/batal tidak bisa lagi.
            if (canonicalStatusOf(data) !== 'on_the_way') throw new Error('STATUS_SKIP');
            if (!receiptApproved(data)) throw new Error('RECEIPT_NOT_APPROVED');
            const finalTotal = finalTotalOf(data);
            if (amount !== null && amount !== finalTotal) throw new Error('CASH_AMOUNT_MISMATCH');
            const { updates } = buildCompletionUpdates(data, uid);
            tx.update(orderRef, updates);
            return { data, updates, finalTotal };
          });
        } catch (e) {
          const map = {
            ORDER_NOT_FOUND: ['Pesanan tidak ditemukan.', 404, 'NOT_FOUND'],
            NOT_OWN_ORDER: ['Bukan pesanan Anda.', 403, 'FORBIDDEN'],
            NOT_CASH_TALANGAN: ['Konfirmasi tunai hanya untuk jastip/belanja tunai.', 400, 'NOT_CASH_TALANGAN'],
            STATUS_SKIP: ['Konfirmasi tunai hanya saat tahap antar.', 400, 'STATUS_SKIP'],
            RECEIPT_NOT_APPROVED: ['Struk belum disetujui pelanggan.', 400, 'RECEIPT_NOT_APPROVED'],
            CASH_AMOUNT_MISMATCH: ['Nominal tunai harus sama dengan total akhir.', 400, 'CASH_AMOUNT_MISMATCH']
          };
          const m = map[e.message];
          if (m) return sendError(res, m[0], m[1], m[2]);
          throw e;
        }
        await logActivity(authCtx, 'cash_received_confirmed',
          `Mengonfirmasi terima tunai ${rupiah(result.finalTotal)} dan menyelesaikan order ${result.data.orderCode || orderId}.`,
          { targetType: 'order', targetId: orderId,
            metadata: { orderCode: result.data.orderCode || '', amount: result.finalTotal } });
        return sendSuccess(res, {
          order: serializeOwnOrder({ ...result.data, ...result.updates }, orderId)
        }, 'Tunai diterima, pesanan selesai.');
      }

      if (action === 'update_status') {
        const { nextStatus } = req.body;
        const deliveryCodeInput = req.body.deliveryCode ?? req.body.recipientCode ?? req.body.packageCode;
        const allowed = ['driver_arrived', 'shopping_in_progress', 'picked_up', 'on_the_way', 'completed'];
        if (!allowed.includes(nextStatus)) {
          return sendError(res, 'Status tujuan tidak valid.', 400, 'INVALID_STATUS');
        }

        let result;
        try {
          // Transaksi: cek transisi + tulis order + kredit dompet atomik,
          // supaya completed hanya sekali dan tidak dobel mengkredit saldo.
          result = await db.runTransaction(async (tx) => {
            const snap = await tx.get(orderRef);
            if (!snap.exists) throw new Error('ORDER_NOT_FOUND');
            const data = snap.data();
            if (!ownsOrder(data, uid)) throw new Error('NOT_OWN_ORDER');
            // Profil resto/lapak dibaca di transaksi yang sama (semua
            // baca sebelum tulis) supaya kredit bersih/utang komisi
            // toko atomik dengan selesai + kredit driver.
            let storeProfile = null;
            if (nextStatus === 'completed' && data.restoId) {
              const storeSnap = await tx.get(
                db.collection('resto_profiles').doc(String(data.restoId)));
              storeProfile = storeSnap.exists ? (storeSnap.data() || {}) : null;
            }

            const currentStatus = canonicalStatusOf(data);
            const allowedNext = transitionsFor(data)[currentStatus] || [];
            if (!allowedNext.includes(nextStatus)) throw new Error('STATUS_SKIP');

            // Serah terima dapur: makanan/mart/lapak dari resto/lapak
            // (restoId ada) tidak boleh antar/selesai sebelum dapur
            // menandai siap. Order lama tanpa restoId tetap jalan.
            if ((nextStatus === 'on_the_way' || nextStatus === 'completed') &&
                needsKitchenReady(data)) {
              throw new Error('KITCHEN_NOT_READY');
            }

            if (isTalanganOrder(data) &&
                (nextStatus === 'on_the_way' || nextStatus === 'completed') &&
                !receiptApproved(data)) {
              // Struk > batas belum disetujui pelanggan (atau belum
              // diunggah): driver tidak boleh antar/selesai.
              throw new Error(data.receiptStatus === 'awaiting_customer_approval'
                ? 'RECEIPT_APPROVAL_PENDING' : 'RECEIPT_NOT_APPROVED');
            }
            if (nextStatus === 'completed') {
              const method = String(data.paymentMethod || 'cash').toLowerCase();
              if (method === 'cash') {
                // Talangan tunai: tombol selesai UI mengirim
                // cashReceived:true sesudah driver konfirmasi terima
                // uang total akhir (atau pakai confirm_cash_received).
                // Tanpa konfirmasi itu server menolak, supaya order
                // tidak selesai sebelum uang diterima.
                if (isTalanganOrder(data)) {
                  const cashOk = Boolean(data.cashConfirmedAt) ||
                    req.body.cashReceived === true ||
                    req.body.cashConfirmed === true;
                  if (!cashOk) throw new Error('CASH_NOT_CONFIRMED');
                  const amount = req.body.amount !== undefined &&
                      req.body.amount !== null
                    ? Math.round(Number(req.body.amount)) : null;
                  if (amount !== null && amount !== finalTotalOf(data)) {
                    throw new Error('CASH_AMOUNT_MISMATCH');
                  }
                } else if (req.body.cashReceived === false) {
                  throw new Error('CASH_NOT_CONFIRMED');
                }
              } else if (data.paymentStatus !== 'paid_verified' &&
                  !isTalanganOrder(data)) {
                // QRIS/transfer belum lunas tidak boleh diselesaikan.
                // Pengecualian: talangan jastip/belanja bayar saat antar
                // (struk sudah disetujui di atas); kredit driver
                // menyusul sekali saat lunas.
                throw new Error('PAYMENT_NOT_VERIFIED');
              }
            }

            if (nextStatus === 'completed') {
              if (data.serviceType === 'reangjastip' && !isTalanganOrder(data)) {
                const stops = Array.isArray(data.stops) ? data.stops : [];
                if (stops.some(st => !st.receiptVerified)) throw new Error('STOPS_INCOMPLETE');
              }
              if (data.serviceType === 'reangexpress' && data.deliveryCodeHash) {
                // Selesai paket wajib kode terima benar. Kode salah dihitung
                // di transaksi yang sama (outcome, bukan throw, supaya
                // hitungan percobaan tetap tersimpan); 5x salah = terkunci
                // + anomali, kode benar sesudahnya pun ditolak.
                if (data.deliveryCodeLocked) {
                  return { codeError: 'DELIVERY_CODE_LOCKED', data };
                }
                if (!deliveryCodeMatches(data, deliveryCodeInput)) {
                  const attempts = Number(data.deliveryCodeAttempts || 0) + 1;
                  const locked = attempts >= MAX_DELIVERY_CODE_ATTEMPTS;
                  tx.update(orderRef, {
                    deliveryCodeAttempts: attempts,
                    deliveryCodeLocked: locked,
                    deliveryCodeAnomaly: locked,
                    updatedAt: FieldValue.serverTimestamp()
                  });
                  return { codeError: 'DELIVERY_CODE_INVALID', lockedNow: locked, data };
                }
              } else if (data.serviceType === 'reangexpress' && !proofPhotoUrl && !data.deliveryProofPhoto) {
                throw new Error('POD_REQUIRED');
              }
            }

            let updates;
            if (nextStatus === 'completed') {
              // Komisi snapshot / 15% basis ongkir, tunai tanpa kredit
              // dompet + komisi tunai tercatat, non-tunai lunas kredit
              // sekali (walletCredited) — semua di buildCompletionUpdates.
              const built = buildCompletionUpdates(data, uid, storeProfile);
              updates = built.updates;
              if (built.credit > 0) {
                tx.update(db.collection('users').doc(uid), {
                  walletBalance: FieldValue.increment(built.credit)
                });
              }
              // Saldo resto/lapak bersih (non-tunai lunas) atau utang
              // komisi (tunai): sekali, transaksi yang sama, tidak
              // dobel dengan kredit driver di atas.
              applyStoreSettlement(tx, built.store);
            } else {
              updates = {
                ...statusPatch(nextStatus, FieldValue, data),
                driverId: uid,
                updatedAt: FieldValue.serverTimestamp()
              };
            }
            if (proofPhotoUrl) updates.deliveryProofPhoto = proofPhotoUrl;

            tx.update(orderRef, updates);
            return { data, updates, currentStatus };
          });
        } catch (e) {
          const map = {
            ORDER_NOT_FOUND: ['Pesanan tidak ditemukan.', 404, 'NOT_FOUND'],
            NOT_OWN_ORDER: ['Bukan pesanan Anda.', 403, 'FORBIDDEN'],
            STATUS_SKIP: ['Urutan status tidak boleh dilompati. Selesaikan tahap sebelumnya dulu.', 400, 'STATUS_SKIP'],
            KITCHEN_NOT_READY: ['Pesanan belum ditandai siap oleh dapur/lapak. Tunggu tanda SIAP DIAMBIL dulu, baru antar.', 400, 'KITCHEN_NOT_READY'],
            STOPS_INCOMPLETE: ['Selesaikan input nominal & foto struk di semua toko terlebih dahulu.', 400, 'STOPS_INCOMPLETE'],
            POD_REQUIRED: ['Unggah foto bukti serah terima paket sebelum menyelesaikan order Express.', 400, 'POD_REQUIRED'],
            RECEIPT_APPROVAL_PENDING: ['Struk melebihi batas, menunggu persetujuan pelanggan sebelum antar.', 400, 'RECEIPT_APPROVAL_PENDING'],
            RECEIPT_NOT_APPROVED: ['Unggah struk dulu dan tunggu persetujuan bila melebihi batas.', 400, 'RECEIPT_NOT_APPROVED'],
            CASH_NOT_CONFIRMED: ['Konfirmasi terima uang tunai total akhir dulu sebelum selesai.', 400, 'CASH_NOT_CONFIRMED'],
            CASH_AMOUNT_MISMATCH: ['Nominal tunai harus sama dengan total akhir.', 400, 'CASH_AMOUNT_MISMATCH'],
            PAYMENT_NOT_VERIFIED: ['Pembayaran pelanggan belum lunas. Selesai setelah lunas.', 400, 'PAYMENT_NOT_VERIFIED']
          };
          const m = map[e.message];
          if (m) return sendError(res, m[0], m[1], m[2]);
          throw e;
        }

        if (result.codeError) {
          if (result.lockedNow) {
            await logActivity(authCtx, 'delivery_code_locked',
              `Kode terima paket terkunci setelah ${MAX_DELIVERY_CODE_ATTEMPTS} kali salah pada order ${result.data.orderCode || orderId}.`,
              { targetType: 'order', targetId: orderId, metadata: { orderCode: result.data.orderCode || '', anomaly: true } });
          }
          // Pesan generik: tidak membocorkan sisa percobaan / isi kode.
          return sendError(res,
            result.codeError === 'DELIVERY_CODE_LOCKED'
              ? 'Kode terima terkunci. Hubungi pemilik lewat CS AI.'
              : 'Kode terima tidak cocok. Periksa lagi kode dari penerima.',
            400, result.codeError);
        }
        const { data, updates } = result;
        const statusLog = {
          driver_arrived: ['driver_arrived', 'Tiba di titik jemput/toko'],
          shopping_in_progress: ['shopping_started', 'Mulai belanja'],
          picked_up: ['package_picked_up', 'Paket sudah diambil'],
          on_the_way: ['order_on_the_way', 'Mulai mengantar'],
          completed: ['order_completed', 'Menyelesaikan order']
        }[nextStatus];
        if (statusLog && result.currentStatus !== nextStatus) {
          await logActivity(authCtx, statusLog[0],
            `${statusLog[1]} ${data.orderCode || orderId}.`,
            { targetType: 'order', targetId: orderId, metadata: { orderCode: data.orderCode || '', serviceType: data.serviceType || '', amount: Number(data.totalAmount || 0) } });
        }
        return sendSuccess(res, { order: serializeOwnOrder({ ...data, ...updates }, orderId) });
      }

      return sendError(res, 'Aksi tidak dikenali.', 400, 'UNKNOWN_ACTION');
    }

    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  } catch (err) {
    if (err.message === 'ORDER_ALREADY_TAKEN') {
      return sendError(res, 'Maaf, order ini baru saja diambil driver lain.', 409, 'ORDER_TAKEN');
    }
    if (err.message === 'ORDER_NOT_AVAILABLE') {
      return sendError(res, 'Order ini belum bisa diambil (belum mencari driver atau sudah berubah).', 409, 'ORDER_NOT_AVAILABLE');
    }
    if (err.message === 'ORDER_NOT_FOUND') {
      return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
    }
    if (err.message === 'VEHICLE_MISMATCH') {
      return sendError(res, 'Jenis armada Anda tidak sesuai dengan layanan pesanan ini.', 400, 'VEHICLE_MISMATCH');
    }
    if (err.message === 'TRANSFER_NOT_VERIFIED') {
      return sendError(res, 'Pembayaran transfer belum disetujui admin. Tunggu lunas dulu.', 400, 'TRANSFER_NOT_VERIFIED');
    }
    if (err.message === 'INSUFFICIENT_BALANCE') {
      return sendError(res, 'Saldo dompet tidak mencukupi.', 400, 'INSUFFICIENT_BALANCE');
    }
    return sendError(res, err.message || 'Terjadi kesalahan server driver.', 500, 'SERVER_ERROR');
  }
};

// Hanya untuk tes mock/unit (test-driver-orders.js); tidak mengubah
// kontrak handler.
module.exports._test = {
  serializeAvailableOrder,
  serializeOwnOrder,
  isPrivateOrderKey,
  maskPhone,
  isVehicleMatch,
  ownsOrder,
  isDriverVerified,
  commissionOfOrder,
  needsKitchenReady,
  transitionsFor,
  buildCompletionUpdates,
  storeSettlementOf,
  maskAccount,
  ACTIVE_STATUSES,
  MAX_EXTRA_FEE_PER_ADD,
  MAX_EXTRA_FEE_TOTAL
};
