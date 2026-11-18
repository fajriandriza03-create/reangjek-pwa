const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');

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
  if (serviceType === 'reangcar') return v === 'mobil' || v === 'car';
  if (serviceType === 'reangbike') return v === 'motor' || v === 'bike';
  // Food, Express, Jastip diprioritaskan untuk motor (atau mobil jika diizinkan)
  return v === 'motor' || v === 'bike';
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
      // Cek apakah driver sudah memegang order aktif (Single Active Order Lock)
      const activeSnap = await db.collection('orders')
        .where('driverId', '==', uid)
        .where('status', 'in', ['driver_assigned', 'driver_arrived', 'shopping_in_progress', 'on_the_way'])
        .limit(1)
        .get();

      const activeOrder = activeSnap.empty
        ? null
        : { id: activeSnap.docs[0].id, ...activeSnap.docs[0].data() };

      // Hanya cari order radar jika driver Online dan tidak sedang memegang order aktif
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
          .filter(o => !skippedIds.includes(o.id))
          .filter(o => isVehicleMatch(user.vehicleType, o.serviceType))
          .filter(o => o.pickupDistKm <= 15) // Radius maksimal 15 km Indramayu
          .sort((a, b) => a.pickupDistKm - b.pickupDistKm);
      }

      // Riwayat & Perhitungan Pendapatan Bersih vs Potongan Komisi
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
        historyOrders.push(data);
        if (data.status === 'completed') {
          totalCompleted += 1;
          const fare = Number(data.totalAmount || 0);
          const commission = Number(data.appCommissionAmount ?? Math.round(fare * 0.15));
          const net = Number(data.driverNetEarning ?? Math.max(0, fare - commission));
          totalGrossFare += fare;
          totalCommission += commission;
          totalNetEarnings += net;
          if ((data.paymentMethod || 'cash') === 'qris') {
            qrisCollected += net;
          } else {
            cashCollected += net;
          }
        }
      });

      return sendSuccess(res, {
        driver: {
          uid,
          name: user.name || 'Mitra Driver',
          email: user.email || '',
          phone: user.phone || '-',
          isOnline: Boolean(user.isOnline),
          accountStatus: user.status || 'active',
          vehicleType: user.vehicleType || 'Motor',
          plateNumber: user.plateNumber || 'E 1234 RJ',
          rating: user.rating || '4.95',
          walletBalance: Number(user.walletBalance || 0)
        },
        activeOrder,
        availableOrders,
        historyOrders,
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
        lat,
        lng,
        stopIndex,
        actualSpentAmount,
        receiptPhotoUrl,
        proofPhotoUrl
      } = req.body || {};

      // 1. Toggle Online / Offline + Simpan Koordinat GPS Driver
      if (action === 'toggle_online') {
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
        return sendSuccess(res, { isOnline: Boolean(isOnline) });
      }

      // 2. Ping Lokasi GPS Live Driver (Saat Online / Mengantar)
      if (action === 'ping_location') {
        if (lat && lng) {
          await db.collection('users').doc(uid).update({
            lastLat: Number(lat),
            lastLng: Number(lng),
            lastLocationAt: FieldValue.serverTimestamp()
          });
          if (orderId) {
            await db.collection('orders').doc(orderId).update({
              driverLat: Number(lat),
              driverLng: Number(lng)
            });
          }
        }
        return sendSuccess(res, { updated: true });
      }

      if (!orderId) {
        return sendError(res, 'ID pesanan wajib disertakan.', 400, 'BAD_REQUEST');
      }

      // 3. Lewati Order (Hanya menyembunyikan dari radar driver ini)
      if (action === 'skip_order') {
        await db.collection('users').doc(uid).update({
          skippedOrderIds: FieldValue.arrayUnion(orderId)
        });
        return sendSuccess(res, { skipped: orderId });
      }

      const orderRef = db.collection('orders').doc(orderId);

      // 4. Terima Order (Transaksi Atomik + Cek Single-Job Lock + Cek Kesesuaian Armada)
      if (action === 'accept') {
        if (!user.isOnline) {
          return sendError(res, 'Aktifkan status Online terlebih dahulu sebelum mengambil order.', 400, 'DRIVER_OFFLINE');
        }

        // Pastikan driver tidak sedang memegang order aktif lain
        const busySnap = await db.collection('orders')
          .where('driverId', '==', uid)
          .where('status', 'in', ['driver_assigned', 'driver_arrived', 'shopping_in_progress', 'on_the_way'])
          .limit(1)
          .get();

        if (!busySnap.empty) {
          return sendError(res, 'Selesaikan order aktif Anda terlebih dahulu sebelum mengambil order baru.', 400, 'DRIVER_BUSY');
        }

        const acceptedData = await db.runTransaction(async (tx) => {
          const snap = await tx.get(orderRef);
          if (!snap.exists) throw new Error('ORDER_NOT_FOUND');
          const data = snap.data();

          if (data.status !== 'searching_driver' || data.driverId) {
            throw new Error('ORDER_ALREADY_TAKEN');
          }
          if (!isVehicleMatch(user.vehicleType, data.serviceType)) {
            throw new Error('VEHICLE_MISMATCH');
          }

          const nextStatus = data.serviceType === 'reangjastip' ? 'shopping_in_progress' : 'driver_assigned';
          const updates = {
            driverId: uid,
            driverName: user.name || 'Mitra Driver ReangJek',
            driverPhone: user.phone || '',
            driverPlate: user.plateNumber || 'E 1234 RJ',
            driverVehicle: user.vehicleType || 'Motor',
            driverLat: Number(user.lastLat || -6.3275),
            driverLng: Number(user.lastLng || 108.3249),
            status: nextStatus,
            acceptedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          };
          tx.update(orderRef, updates);
          return { id: snap.id, ...data, ...updates };
        });

        return sendSuccess(res, { order: acceptedData });
      }

      // 5. Konfirmasi Struk & Nominal Belanja Per Toko (Khusus ReangJastip)
      if (action === 'confirm_jastip_stop') {
        const snap = await orderRef.get();
        if (!snap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
        const data = snap.data();
        if (data.driverId !== uid) return sendError(res, 'Bukan pesanan Anda.', 403, 'FORBIDDEN');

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
        const deliveryFee = Number(data.totalAmount || 0);
        const finalGrandTotal = actualGoodsTotal + deliveryFee;

        const updates = {
          stops,
          actualGoodsAmount: actualGoodsTotal,
          finalGrandTotal,
          priceStatus: allDone ? 'confirmed_by_driver' : 'partial_receipt_uploaded',
          status: allDone ? 'on_the_way' : 'shopping_in_progress',
          updatedAt: FieldValue.serverTimestamp()
        };

        await orderRef.update(updates);
        return sendSuccess(res, { order: { id: snap.id, ...data, ...updates } });
      }

      // 6. Update Progres Status (driver_arrived -> on_the_way -> completed) + Bukti Foto POD
      if (action === 'update_status') {
        const { nextStatus } = req.body;
        const allowed = ['driver_arrived', 'on_the_way', 'completed'];
        if (!allowed.includes(nextStatus)) {
          return sendError(res, 'Status tujuan tidak valid.', 400, 'INVALID_STATUS');
        }

        const snap = await orderRef.get();
        if (!snap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
        const data = snap.data();
        if (data.driverId !== uid) return sendError(res, 'Bukan pesanan Anda.', 403, 'FORBIDDEN');

        // Validasi khusus sebelum menyelesaikan order
        if (nextStatus === 'completed') {
          if (data.serviceType === 'reangjastip') {
            const stops = Array.isArray(data.stops) ? data.stops : [];
            if (stops.some(st => !st.receiptVerified)) {
              return sendError(res, 'Selesaikan input nominal & foto struk di semua toko terlebih dahulu.', 400, 'STOPS_INCOMPLETE');
            }
          }
          if (data.serviceType === 'reangexpress' && !proofPhotoUrl) {
            return sendError(res, 'Unggah foto bukti serah terima paket sebelum menyelesaikan order Express.', 400, 'POD_REQUIRED');
          }
        }

        const updates = {
          status: nextStatus,
          updatedAt: FieldValue.serverTimestamp()
        };
        if (proofPhotoUrl) {
          updates.deliveryProofPhoto = proofPhotoUrl;
        }
        if (nextStatus === 'completed') {
          const fare = Number(data.totalAmount || 0);
          const commission = Math.round(fare * 0.15);
          const netEarning = Math.max(0, fare - commission);
          updates.appCommissionAmount = commission;
          updates.driverNetEarning = netEarning;
          updates.completedAt = FieldValue.serverTimestamp();
        }

        await orderRef.update(updates);
        return sendSuccess(res, { order: { id: snap.id, ...data, ...updates } });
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
    return sendError(res, err.message || 'Terjadi kesalahan server driver.', 500, 'SERVER_ERROR');
  }
};
