const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');

module.exports = async function handler(req, res) {
  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;

  const { uid, user } = authCtx;
  if (user.role !== 'driver' && user.role !== 'super_admin') {
    return sendError(res, 'Akses ditolak. Akun Anda bukan Mitra Driver.', 403, 'FORBIDDEN');
  }

  try {
    if (req.method === 'GET') {
      // Ambil order aktif yang sedang dipegang driver ini
      const activeSnap = await db.collection('orders')
        .where('driverId', '==', uid)
        .where('status', 'in', ['driver_assigned', 'driver_arrived', 'shopping_in_progress', 'on_the_way'])
        .limit(1)
        .get();

      const activeOrder = activeSnap.empty
        ? null
        : { id: activeSnap.docs[0].id, ...activeSnap.docs[0].data() };

      // Ambil daftar order baru yang sedang mencari driver
      const openSnap = await db.collection('orders')
        .where('status', '==', 'searching_driver')
        .limit(15)
        .get();

      const availableOrders = openSnap.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      }));

      // Hitung pendapatan selesai hari ini
      const doneSnap = await db.collection('orders')
        .where('driverId', '==', uid)
        .where('status', '==', 'completed')
        .limit(50)
        .get();

      let totalCompleted = 0;
      let totalEarnings = 0;
      doneSnap.forEach(d => {
        const data = d.data();
        totalCompleted += 1;
        totalEarnings += Number(data.driverNetEarning || data.totalAmount || 0);
      });

      return sendSuccess(res, {
        driver: {
          uid,
          name: user.name,
          phone: user.phone,
          isOnline: Boolean(user.isOnline),
          vehicleType: user.vehicleType || 'motor',
          plateNumber: user.plateNumber || '-'
        },
        activeOrder,
        availableOrders,
        stats: { totalCompleted, totalEarnings }
      });
    }

    if (req.method === 'POST') {
      const { action, orderId, isOnline, stopIndex, actualSpentAmount, receiptPhotoUrl } = req.body || {};

      // Toggle Online / Offline
      if (action === 'toggle_online') {
        await db.collection('users').doc(uid).update({
          isOnline: Boolean(isOnline),
          updatedAt: FieldValue.serverTimestamp()
        });
        return sendSuccess(res, { isOnline: Boolean(isOnline) });
      }

      if (!orderId) {
        return sendError(res, 'ID pesanan wajib disertakan.', 400, 'BAD_REQUEST');
      }

      const orderRef = db.collection('orders').doc(orderId);

      // Ambil Order secara atomik (Transaction)
      if (action === 'accept') {
        const acceptedData = await db.runTransaction(async (tx) => {
          const snap = await tx.get(orderRef);
          if (!snap.exists) throw new Error('ORDER_NOT_FOUND');
          const data = snap.data();
          if (data.status !== 'searching_driver') throw new Error('ORDER_ALREADY_TAKEN');

          const nextStatus = data.serviceType === 'reangjastip' ? 'shopping_in_progress' : 'driver_assigned';
          const updates = {
            driverId: uid,
            driverName: user.name || 'Mitra Driver ReangJek',
            driverPhone: user.phone || '',
            driverPlate: user.plateNumber || '-',
            status: nextStatus,
            acceptedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          };
          tx.update(orderRef, updates);
          return { id: snap.id, ...data, ...updates };
        });

        return sendSuccess(res, { order: acceptedData });
      }

      // Konfirmasi Belanja & Struk Per Toko pada ReangJastip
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

      // Update progres status umum (arrived -> on_the_way -> completed)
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

        if (nextStatus === 'completed' && data.serviceType === 'reangjastip') {
          const stops = Array.isArray(data.stops) ? data.stops : [];
          if (stops.some(st => !st.receiptVerified)) {
            return sendError(res, 'Selesaikan input nominal & foto struk di semua toko terlebih dahulu.', 400, 'STOPS_INCOMPLETE');
          }
        }

        const updates = {
          status: nextStatus,
          updatedAt: FieldValue.serverTimestamp()
        };
        if (nextStatus === 'completed') {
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
    return sendError(res, err.message || 'Terjadi kesalahan server driver.', 500, 'SERVER_ERROR');
  }
};
