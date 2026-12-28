const crypto = require('crypto');
const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { logActivity, rupiah } = require('../shared/activity-log');
const { isTalanganOrder, priceCapOf, receiptApproved, finalTotalOf,
  walletCreditAmountOf } = require('../shared/jastip-talangan');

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
  const v = String(driverVehicle || 'motor').toLowerCase();
  // Driver mobil hanya ReangCar. Semua layanan lain
  // (ReangBike/ReangFood/ReangMart/ReangJastip/ReangExpress)
  // hanya driver motor.
  if (serviceType === 'reangcar') return v === 'mobil' || v === 'car';
  return v === 'motor' || v === 'bike';
}

// --- Serializer privasi -------------------------------------------------
// Tawaran (belum diterima): driver hanya lihat area umum, nama depan,
// koordinat jemput dibulatkan 3 desimal (~100 m). Nomor HP, nama lengkap,
// alamat persis & catatan pelanggan tidak keluar sebelum order diterima.
function firstNameOnly(name) {
  return String(name || '').trim().split(/\s+/)[0] || '';
}

function generalArea(address) {
  return String(address || '')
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
  const snap = Number(data?.driverNetEarning);
  if (data?.driverNetEarning !== undefined && data?.driverNetEarning !== null && Number.isFinite(snap)) {
    return snap;
  }
  // Order lama tanpa snapshot komisi: perkiraan bersih 85%. Basis tahap 4
  // ongkir saja (total memuat nilai belanjaan); layanan lama tetap total
  // agar perilaku makanan/motor tidak berubah.
  const base = serviceKindOf(data?.serviceType)
    ? Number(data?.deliveryFee || data?.totalAmount || 0)
    : Number(data?.totalAmount || 0);
  return Math.round(base * 0.85);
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
    totalAmount: Number(o.totalAmount || 0)
  };
}

const PRIVATE_ORDER_KEYS = [
  'customerPhone', 'recipientPhone', 'paymentProofUrl', 'transferProofHash', 'transferClaimedAmount', 'transferUniqueCode', 'transferPayAmount', 'transferExpiresAt', 'qrisUniqueCode', 'qrisPayAmount', 'driverPhone',
  // Kode terima paket hanya untuk pengirim; driver tidak pernah melihat
  // kode, hash, salt, maupun hitungan percobaannya.
  'deliveryCode', 'deliveryCodeHash', 'deliveryCodeSalt',
  'deliveryCodeAttempts', 'deliveryCodeLocked', 'deliveryCodeAnomaly',
  // Foto/hash struk hanya pelanggan pemilik + super admin, bukan driver.
  'receiptPhotoHash', 'receiptPhotoUrl', 'receiptPhotoDataUrl'
];

// Order aktif/riwayat milik driver ini: alamat & koordinat persis boleh
// (untuk navigasi), tapi nomor HP pelanggan/penerima/driver dan bukti
// bayar tidak pernah dikirim ke HP driver.
function serializeOwnOrder(data, id) {
  const clean = (v) => {
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === 'object' && v.constructor === Object) {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (!PRIVATE_ORDER_KEYS.includes(k)) out[k] = clean(val);
      }
      return out;
    }
    return v;
  };
  const out = clean(data || {});
  if (id) out.id = id;
  if (isTalanganOrder(data)) {
    out.priceCap = priceCapOf(data);
    out.receiptStatus = data.receiptStatus || 'none';
    out.receiptTotal = data.receiptTotal ?? null;
    out.approvedReceiptTotal = data.approvedReceiptTotal ?? null;
    out.finalTotalAmount = finalTotalOf(data);
    out.provisionalFinalTotal = data.provisionalFinalTotal ?? null;
    out.payOnDelivery = true;
    out.driverAdvance = true;
    out.hasReceiptPhoto = Boolean(data.receiptPhotoHash);
  }
  return out;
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
      const activeSnap = await db.collection('orders')
        .where('driverId', '==', uid)
        .where('status', 'in', ['driver_assigned', 'driver_arrived', 'shopping_in_progress', 'picked_up', 'on_the_way'])
        .limit(1)
        .get();

      const activeOrder = activeSnap.empty
        ? null
        : serializeOwnOrder(activeSnap.docs[0].data(), activeSnap.docs[0].id);

      let availableOrders = [];
      if (user.isOnline && !activeOrder) {
        const openSnap = await db.collection('orders')
          .where('status', '==', 'searching_driver')
          .limit(30)
          .get();

        const dLat = Number(user.lastLat || -6.3275);
        const dLng = Number(user.lastLng || 108.3249);
        const skippedIds = Array.isArray(user.skippedOrderIds) ? user.skippedOrderIds : [];

        availableOrders = openSnap.docs
          .map(doc => {
            const data = doc.data();
            const pickupDistKm = calcDistanceKm(dLat, dLng, data.pickup?.lat, data.pickup?.lng);
            return { id: doc.id, ...data, pickupDistKm };
          })
          .filter(o => !skippedIds.includes(o.id) && !o.driverId && !o.driverUid)
          .filter(o => isTalanganOrder(o) || !(o.paymentMethod === 'transfer' && o.paymentStatus !== 'paid_verified'))
          .filter(o => isVehicleMatch(user.vehicleType, o.serviceType))
          .filter(o => o.pickupDistKm <= 15)
          .sort((a, b) => a.pickupDistKm - b.pickupDistKm)
          .map(serializeAvailableOrder);
      }

      const historySnap = await db.collection('orders')
        .where('driverId', '==', uid)
        .where('status', 'in', ['completed', 'cancelled'])
        .limit(40)
        .get();

      let totalCompleted = 0;
      let totalGrossFare = 0;
      let totalNetEarnings = 0;
      let totalCommission = 0;
      let cashCollected = 0;
      let qrisCollected = 0;
      const historyOrders = [];

      historySnap.forEach(d => {
        const data = { id: d.id, ...d.data() };
        historyOrders.push(serializeOwnOrder(d.data(), d.id));
        if (data.status === 'completed') {
          totalCompleted += 1;
          const fare = Number(finalTotalOf(data) ?? data.totalAmount ?? 0);
          const commission = Number(data.appCommissionAmount ?? Math.round((serviceKindOf(data.serviceType) ? Number(data.deliveryFee || fare) : fare) * 0.15));
          const net = isTalanganOrder(data)
            ? walletCreditAmountOf(data)
            : Number(data.driverNetEarning ?? Math.max(0, fare - commission));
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
      const cashouts = cashoutSnap.docs.map(d => ({ id: d.id, ...d.data() }));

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
          bankAccountNumber: user.bankAccountNumber || '',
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
        if (Boolean(isOnline) && ['pending', 'rejected'].includes(user.verificationStatus)) {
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
        const amount = Number(req.body.amount || 0);
        const currentWallet = Number(user.walletBalance || 0);
        if (amount < 20000) {
          return sendError(res, 'Minimal pencairan saldo adalah Rp 20.000.', 400, 'MIN_CASHOUT');
        }
        if (amount > currentWallet) {
          return sendError(res, 'Saldo dompet tidak mencukupi untuk nominal tersebut.', 400, 'INSUFFICIENT_BALANCE');
        }
        if (!user.bankName || !user.bankAccountNumber) {
          return sendError(res, 'Rekening pencairan belum didaftarkan oleh Admin. Hubungi Admin Operasional.', 400, 'BANK_REQUIRED');
        }

        await db.runTransaction(async (tx) => {
          const uRef = db.collection('users').doc(uid);
          const uSnap = await tx.get(uRef);
          const bal = Number(uSnap.data()?.walletBalance || 0);
          if (amount > bal) throw new Error('INSUFFICIENT_BALANCE');

          tx.update(uRef, { walletBalance: bal - amount });
          const coRef = db.collection('driver_cashouts').doc();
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
        });

        await logActivity(authCtx, 'cashout_requested',
          `Mengajukan pencairan saldo ${rupiah(amount)}.`,
          { targetType: 'cashout', targetId: uid, metadata: { amount } });
        return sendSuccess(res, { requested: true, amount });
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
            if (pingSnap.data().driverId !== uid) {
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
        if (['pending', 'rejected'].includes(user.verificationStatus)) {
          return sendError(res, 'Akun driver Anda belum terverifikasi super admin.', 403, 'DRIVER_NOT_VERIFIED');
        }
        if (!user.isOnline) {
          return sendError(res, 'Aktifkan status Online terlebih dahulu sebelum mengambil order.', 400, 'DRIVER_OFFLINE');
        }
        const busySnap = await db.collection('orders')
          .where('driverId', '==', uid)
          .where('status', 'in', ['driver_assigned', 'driver_arrived', 'shopping_in_progress', 'picked_up', 'on_the_way'])
          .limit(1)
          .get();

        if (!busySnap.empty) {
          return sendError(res, 'Selesaikan order aktif Anda terlebih dahulu.', 400, 'DRIVER_BUSY');
        }

        const acceptedData = await db.runTransaction(async (tx) => {
          const snap = await tx.get(orderRef);
          if (!snap.exists) throw new Error('ORDER_NOT_FOUND');
          const data = snap.data();

          if (data.status !== 'searching_driver' || data.driverId) {
            throw new Error('ORDER_ALREADY_TAKEN');
          }
          // Talangan jastip/belanja dibayar saat antar: driver boleh
          // menerima & mengantar tanpa lunas awal. Layanan lain tetap.
          if (!isTalanganOrder(data) && data.paymentMethod === 'transfer' &&
              data.paymentStatus !== 'paid_verified') {
            throw new Error('TRANSFER_NOT_VERIFIED');
          }
          if (!isVehicleMatch(user.vehicleType, data.serviceType)) {
            throw new Error('VEHICLE_MISMATCH');
          }

          // Tahap 4: semua layanan mulai dari driver_assigned (= diterima),
          // lalu tahap berikutnya per layanan di update_status. Order jastip
          // lama yang sudah shopping_in_progress tetap bisa lanjut.
          const nextStatus = 'driver_assigned';
          const updates = {
            driverId: uid,
            driverName: user.name || 'Mitra Driver ReangJek',
            // Nomor HP driver tidak disimpan di order (chat dalam aplikasi saja);
            // delete() sekalian membersihkan sisa field lama bila ada.
            driverPhone: FieldValue.delete(),
            driverRating: user.rating ?? '5.0',
            driverPlate: user.plateNumber || '-',
            driverVehicle: user.vehicleType || 'Motor',
            driverLat: Number(user.lastLat || -6.3275),
            driverLng: Number(user.lastLng || 108.3249),
            status: nextStatus,
            orderStatus: 'ACCEPTED',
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
        const feeVal = Number(extraAmount || 0);
        if (feeVal <= 0 || !extraReason) {
          return sendError(res, 'Nominal & keterangan biaya tambahan wajib diisi.', 400, 'INVALID_EXTRA_FEE');
        }
        const snap = await orderRef.get();
        if (!snap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
        const data = snap.data();
        if (data.driverId !== uid) return sendError(res, 'Bukan pesanan Anda.', 403, 'FORBIDDEN');
        if (isTalanganOrder(data)) {
          return sendError(res, 'Total akhir talangan = ongkir + struk disetujui, tidak ada biaya tambahan.', 400, 'EXTRA_FEE_NOT_ALLOWED');
        }

        const currentExtras = Array.isArray(data.extraFees) ? [...data.extraFees] : [];
        currentExtras.push({
          amount: feeVal,
          reason: String(extraReason).trim(),
          photoUrl: extraPhotoUrl || null,
          addedAt: new Date().toISOString()
        });
        const totalExtra = currentExtras.reduce((s, e) => s + Number(e.amount || 0), 0);
        const baseGrand = Number(data.finalGrandTotal || data.totalAmount || 0) - Number(data.extraFeeTotal || 0);

        await orderRef.update({
          extraFees: currentExtras,
          extraFeeTotal: totalExtra,
          finalGrandTotal: baseGrand + totalExtra,
          updatedAt: FieldValue.serverTimestamp()
        });

        await logActivity(authCtx, 'extra_fee_added',
          `Menambah biaya tambahan ${rupiah(feeVal)} pada order ${data.orderCode || orderId}.`,
          { targetType: 'order', targetId: orderId, metadata: { amount: feeVal } });
        return sendSuccess(res, { totalExtra });
      }

      if (action === 'confirm_jastip_stop') {
        const snap = await orderRef.get();
        if (!snap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
        const data = snap.data();
        if (data.driverId !== uid) return sendError(res, 'Bukan pesanan Anda.', 403, 'FORBIDDEN');
        if (isTalanganOrder(data)) {
          // Jalur lama menyimpan foto struk di order & melewati
          // persetujuan pelanggan; talangan wajib lewat driver/receipt.
          return sendError(res, 'Unggah struk lewat menu struk (driver/receipt) agar disetujui pelanggan bila melebihi batas.', 400, 'USE_RECEIPT_ENDPOINT');
        }

        if (data.status !== 'shopping_in_progress') {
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
      orderStatus: 'COMPLETED',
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
          stops,
          actualGoodsAmount: actualGoodsTotal,
          finalGrandTotal,
          priceStatus: allDone ? 'confirmed_by_driver' : 'partial_receipt_uploaded',
          status: allDone ? 'on_the_way' : 'shopping_in_progress',
          orderStatus: allDone ? 'ON_THE_WAY' : 'SHOPPING_IN_PROGRESS',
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
        // Tidak ada kredit dompet (uang sudah di tangan driver).
        const amount = req.body.amount !== undefined && req.body.amount !== null
          ? Math.round(Number(req.body.amount)) : null;
        let result;
        try {
          result = await db.runTransaction(async (tx) => {
            const snap = await tx.get(orderRef);
            if (!snap.exists) throw new Error('ORDER_NOT_FOUND');
            const data = snap.data();
            if (data.driverId !== uid) throw new Error('NOT_OWN_ORDER');
            if (!isTalanganOrder(data) || (data.paymentMethod || 'cash') !== 'cash') {
              throw new Error('NOT_CASH_TALANGAN');
            }
            if (data.status !== 'on_the_way') throw new Error('STATUS_SKIP');
            if (!receiptApproved(data)) throw new Error('RECEIPT_NOT_APPROVED');
            const finalTotal = finalTotalOf(data);
            if (amount !== null && amount !== finalTotal) throw new Error('CASH_AMOUNT_MISMATCH');
            const updates = {
              status: 'completed',
              orderStatus: 'COMPLETED',
              paymentStatus: 'cash_received',
              cashConfirmedAt: FieldValue.serverTimestamp(),
              cashConfirmedAmount: finalTotal,
              totalAmount: finalTotal,
              finalGrandTotal: finalTotal,
              finalTotalAmount: finalTotal,
              completedAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp()
            };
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

        // Guard transisi: status tidak boleh loncat / mundur / diulang.
        // Pemetaan tahap tugas -> status repo:
        //   diterima=driver_assigned, sampai toko=driver_arrived,
        //   belanja=shopping_in_progress, paket diambil=picked_up.
        // Jastip/belanja: driver_assigned -> driver_arrived ->
        //   shopping_in_progress -> on_the_way -> completed.
        // Paket (ada kode terima): driver_assigned -> picked_up ->
        //   on_the_way -> completed (kode wajib benar).
        // Ride & makanan/mart: jalur lama persis. Express lama tanpa kode
        //   terima: jalur lama + foto bukti serah terima.
        const transitionsFor = (data) => {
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
        };
        const ORDER_STATUS_SYNC = {
          driver_arrived: 'DRIVER_ARRIVED',
          shopping_in_progress: 'SHOPPING_IN_PROGRESS',
          picked_up: 'PICKED_UP',
          on_the_way: 'ON_THE_WAY',
          completed: 'COMPLETED'
        };

        let result;
        try {
          // Transaksi: cek transisi + tulis order + kredit dompet atomik,
          // supaya completed tidak bisa dobel mengkredit saldo.
          result = await db.runTransaction(async (tx) => {
            const snap = await tx.get(orderRef);
            if (!snap.exists) throw new Error('ORDER_NOT_FOUND');
            const data = snap.data();
            if (data.driverId !== uid) throw new Error('NOT_OWN_ORDER');

            const allowedNext = transitionsFor(data)[data.status] || [];
            if (!allowedNext.includes(nextStatus)) throw new Error('STATUS_SKIP');

            if (isTalanganOrder(data) &&
                (nextStatus === 'on_the_way' || nextStatus === 'completed') &&
                !receiptApproved(data)) {
              // Struk > batas belum disetujui pelanggan (atau belum
              // diunggah): driver tidak boleh antar/selesai.
              throw new Error(data.receiptStatus === 'awaiting_customer_approval'
                ? 'RECEIPT_APPROVAL_PENDING' : 'RECEIPT_NOT_APPROVED');
            }
            if (isTalanganOrder(data) && nextStatus === 'completed') {
              if ((data.paymentMethod || 'cash') === 'cash') {
                const cashOk = Boolean(data.cashConfirmedAt) ||
                  req.body.cashReceived === true;
                if (!cashOk) throw new Error('CASH_NOT_CONFIRMED');
              } else if (data.paymentStatus !== 'paid_verified') {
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

            const updates = {
              status: nextStatus,
              orderStatus: ORDER_STATUS_SYNC[nextStatus],
              updatedAt: FieldValue.serverTimestamp()
            };
            if (proofPhotoUrl) updates.deliveryProofPhoto = proofPhotoUrl;

            if (nextStatus === 'completed') {
              // Komisi pakai snapshot order (dari ride-fare saat order dibuat)
              // bila ada; order lama tanpa snapshot: 15% total seperti dulu.
              const hasSnapshot =
                data.appCommissionAmount !== undefined && data.appCommissionAmount !== null &&
                data.driverNetEarning !== undefined && data.driverNetEarning !== null &&
                Number.isFinite(Number(data.appCommissionAmount)) &&
                Number.isFinite(Number(data.driverNetEarning));
              const fare = serviceKindOf(data.serviceType)
                ? Number(data.deliveryFee || data.totalAmount || 0)
                : Number(data.totalAmount || 0);
              const commission = hasSnapshot
                ? Number(data.appCommissionAmount)
                : Math.round(fare * 0.15);
              const netEarning = hasSnapshot
                ? Number(data.driverNetEarning)
                : Math.max(0, fare - commission);
              updates.appCommissionAmount = commission;
              updates.driverNetEarning = netEarning;
              updates.completedAt = FieldValue.serverTimestamp();
              if (data.deliveryCodeHash) {
                // Kode sudah terpakai: hapus teks kode dari order.
                updates.deliveryCode = FieldValue.delete();
                updates.deliveryCodeVerifiedAt = FieldValue.serverTimestamp();
              }

              if (isTalanganOrder(data)) {
                const finalTotal = finalTotalOf(data);
                updates.totalAmount = finalTotal;
                updates.finalGrandTotal = finalTotal;
                updates.finalTotalAmount = finalTotal;
                if ((data.paymentMethod || 'cash') === 'cash') {
                  // Tunai: driver sudah terima total akhir, tanpa kredit.
                  updates.paymentStatus = 'cash_received';
                  updates.cashConfirmedAt = data.cashConfirmedAt ||
                    FieldValue.serverTimestamp();
                  updates.cashConfirmedAmount = finalTotal;
                }
              }
              // Dompet dikredit sekali untuk QRIS/transfer yang sudah
              // lunas (paid_verified). Talangan: ongkir bersih +
              // penggantian talangan struk; komisi hanya dari ongkir.
              // Tunai tidak mengkredit dompet.
              if (['qris', 'transfer'].includes(data.paymentMethod || 'cash') &&
                  data.paymentStatus === 'paid_verified' && !data.walletCredited) {
                const credit = isTalanganOrder(data)
                  ? walletCreditAmountOf(data) : netEarning;
                if (credit > 0) {
                  tx.update(db.collection('users').doc(uid), {
                    walletBalance: FieldValue.increment(credit)
                  });
                  updates.walletCredited = true;
                  updates.walletCreditedAmount = credit;
                }
              }
            }

            tx.update(orderRef, updates);
            return { data, updates };
          });
        } catch (e) {
          const map = {
            ORDER_NOT_FOUND: ['Pesanan tidak ditemukan.', 404, 'NOT_FOUND'],
            NOT_OWN_ORDER: ['Bukan pesanan Anda.', 403, 'FORBIDDEN'],
            STATUS_SKIP: ['Urutan status tidak boleh dilompati. Selesaikan tahap sebelumnya dulu.', 400, 'STATUS_SKIP'],
            STOPS_INCOMPLETE: ['Selesaikan input nominal & foto struk di semua toko terlebih dahulu.', 400, 'STOPS_INCOMPLETE'],
            POD_REQUIRED: ['Unggah foto bukti serah terima paket sebelum menyelesaikan order Express.', 400, 'POD_REQUIRED'],
            RECEIPT_APPROVAL_PENDING: ['Struk melebihi batas, menunggu persetujuan pelanggan sebelum antar.', 400, 'RECEIPT_APPROVAL_PENDING'],
            RECEIPT_NOT_APPROVED: ['Unggah struk dulu dan tunggu persetujuan bila melebihi batas.', 400, 'RECEIPT_NOT_APPROVED'],
            CASH_NOT_CONFIRMED: ['Konfirmasi terima uang tunai total akhir dulu sebelum selesai.', 400, 'CASH_NOT_CONFIRMED'],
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
        if (statusLog && data.status !== nextStatus) {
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
