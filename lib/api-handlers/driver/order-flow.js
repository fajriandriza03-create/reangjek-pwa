const Busboy = require('busboy');
const { db, storage, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText
} = require('../_lib/responseHelper');
const { logActivity } = require('../shared/activity-log');

function parsePodMultipart(req) {
  return new Promise((resolve, reject) => {
    const busboy = Busboy({
      headers: req.headers,
      limits: { fileSize: 2 * 1024 * 1024, files: 1 }
    });

    const fields = {};
    let fileData = null;

    busboy.on('field', (name, val) => {
      fields[name] = val;
    });

    busboy.on('file', (name, file, info) => {
      const { mimeType } = info;
      const chunks = [];
      let tooLarge = false;

      file.on('limit', () => {
        tooLarge = true;
      });
      file.on('data', (chunk) => chunks.push(chunk));
      file.on('end', () => {
        if (tooLarge) {
          reject(new Error('Ukuran foto POD maksimal 2MB.'));
          return;
        }
        if (chunks.length > 0) {
          fileData = { mimeType, buffer: Buffer.concat(chunks) };
        }
      });
    });

    busboy.on('finish', () => resolve({ fields, fileData }));
    busboy.on('error', reject);
    req.pipe(busboy);
  });
}

/**
 * Siklus Hidup Order Driver (Radar Order Masuk, Terima Order, Jemput/Ambil, & Selesai + Foto POD)
 * GET  /api/driver/order-flow -> Ambil order aktif driver & daftar order tersedia di Indramayu
 * POST /api/driver/order-flow -> action: ACCEPT | PICKED_UP | ON_THE_WAY | COMPLETE (JSON atau multipart foto POD)
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['driver', 'super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'drv_flow', maxRequests: 80, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  const drvRef = db.collection('driver_profiles').doc(authCtx.uid);
  const drvSnap = await drvRef.get();
  const drvProfile = drvSnap.exists ? drvSnap.data() : {};

  if (req.method === 'GET') {
    const [activeSnap, poolSnap] = await Promise.all([
      db.collection('orders')
        .where('driverUid', '==', authCtx.uid)
        .where('orderStatus', 'in', ['ACCEPTED', 'PICKED_UP', 'ON_THE_WAY'])
        .limit(5)
        .get(),
      db.collection('orders')
        .where('orderStatus', '==', 'SEARCHING_DRIVER')
        .limit(30)
        .get()
    ]);

    const activeOrders = activeSnap.docs.map((d) => ({ orderId: d.id, ...d.data() }));
    const filters = Array.isArray(drvProfile.serviceFilters) ? drvProfile.serviceFilters : [];
    const maxModal = Number(drvProfile.maxCashModal || 100000);

    // Filter order tersedia sesuai jenis armada/layanan & batas uang modal belanja
    const availableOrders = poolSnap.docs
      .map((d) => ({ orderId: d.id, ...d.data() }))
      .filter((o) => {
        if (filters.length > 0 && !filters.includes(o.serviceType)) return false;
        if (['REANG_FOOD', 'REANG_MART', 'REANG_JASTIP'].includes(o.serviceType) && o.paymentMethod === 'CASH') {
          if (Number(o.itemsSubtotal || 0) > maxModal) return false;
        }
        return true;
      })
      .sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));

    return sendSuccess(res, {
      activeOrders,
      availableOrders
    });
  }

  if (req.method === 'POST') {
    const contentType = req.headers['content-type'] || '';

    // Mode Multipart: Penyelesaian Order + Upload Foto Bukti Pengantaran (POD)
    if (contentType.includes('multipart/form-data')) {
      try {
        const { fields, fileData } = await parsePodMultipart(req);
        const orderId = sanitizeText(fields.orderId || '', 80);

        if (!orderId) {
          return sendError(res, 'Order ID wajib disertakan.', 400, 'MISSING_ORDER_ID');
        }

        const orderRef = db.collection('orders').doc(orderId);
        const orderSnap = await orderRef.get();
        if (!orderSnap.exists) {
          return sendError(res, 'Pesanan tidak ditemukan.', 404, 'ORDER_NOT_FOUND');
        }

        const order = orderSnap.data();
        if (order.driverUid !== authCtx.uid && authCtx.user.role !== 'super_admin') {
          return sendError(res, 'Anda bukan driver yang ditugaskan pada pesanan ini.', 403, 'FORBIDDEN_ORDER');
        }

        if (order.orderStatus === 'COMPLETED') {
          return sendError(res, 'Pesanan ini sudah diselesaikan sebelumnya.', 400, 'ALREADY_COMPLETED');
        }

        let podPhotoUrl = '';
        if (fileData) {
          const allowedMimes = ['image/jpeg', 'image/png', 'image/webp'];
          if (!allowedMimes.includes(fileData.mimeType)) {
            return sendError(res, 'Format foto POD harus JPG, PNG, atau WEBP.', 400, 'INVALID_MIME');
          }
          const ext = fileData.mimeType === 'image/png' ? 'png' : fileData.mimeType === 'image/webp' ? 'webp' : 'jpg';
          const objectPath = `pod_photos/${orderId}_${Date.now()}.${ext}`;
          const bucket = storage.bucket();
          const fileRef = bucket.file(objectPath);

          await fileRef.save(fileData.buffer, {
            metadata: { contentType: fileData.mimeType }
          });
          await fileRef.makePublic();
          podPhotoUrl = `https://storage.googleapis.com/${bucket.name}/${objectPath}`;
        }

        await completeOrderAndSettleWallets(orderRef, order, drvRef, podPhotoUrl);
        await logActivity(authCtx, 'order_completed',
          `Menyelesaikan order ${order.orderCode || orderId}.`,
          { targetType: 'order', targetId: orderId, metadata: { orderCode: order.orderCode || '', serviceType: order.serviceType || '' } });
        return sendSuccess(res, { orderId, orderStatus: 'COMPLETED',
      status: 'completed', podPhotoUrl }, 'Perjalanan selesai! Pendapatan & poin berlian dicatat.');
      } catch (err) {
        return sendError(res, err.message || 'Gagal menyelesaikan pesanan.', 400, 'COMPLETE_ERROR');
      }
    }

    // Mode JSON: ACCEPT, PICKED_UP, ON_THE_WAY, atau COMPLETE tanpa foto baru
    const body = req.body || {};
    const action = body.action;
    const orderId = sanitizeText(body.orderId || '', 80);

    if (!orderId) {
      return sendError(res, 'Order ID wajib disertakan.', 400, 'MISSING_ORDER_ID');
    }

    const orderRef = db.collection('orders').doc(orderId);
    const orderSnap = await orderRef.get();
    if (!orderSnap.exists) {
      return sendError(res, 'Pesanan tidak ditemukan.', 404, 'ORDER_NOT_FOUND');
    }

    const order = orderSnap.data();

    if (action === 'ACCEPT') {
      if (!drvProfile.isOnline) {
        return sendError(res, 'Aktifkan status Online terlebih dahulu sebelum menerima order.', 400, 'DRIVER_OFFLINE');
      }
      const curSt = String(order.orderStatus || order.status || '').toUpperCase();
      if ((curSt !== 'SEARCHING_DRIVER' && curSt !== 'PENDING') || order.driverUid || order.driverId) {
        return sendError(res, 'Maaf, pesanan ini sudah diambil oleh mitra driver lain.', 409, 'ORDER_ALREADY_TAKEN');
      }

      await orderRef.update({
        driverUid: authCtx.uid,
        driverSnapshot: {
          name: authCtx.user.name || 'Mitra ReangJek',
          plateNumber: drvProfile.plateNumber || '-',
          vehicleType: drvProfile.vehicleType || 'MOTOR',
          vehicleModel: drvProfile.vehicleModel || ''
        },
        driverId: authCtx.uid,
        status: 'driver_assigned',
        orderStatus: 'ACCEPTED',
        acceptedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });

      await logActivity(authCtx, 'order_accepted',
        `Menerima order ${order.orderCode || orderId}.`,
        { targetType: 'order', targetId: orderId, metadata: { orderCode: order.orderCode || '', serviceType: order.serviceType || '' } });
      return sendSuccess(res, { orderId, orderStatus: 'ACCEPTED' }, 'Order berhasil diambil! Segera menuju titik jemput.');
    }

    if (order.driverUid !== authCtx.uid && authCtx.user.role !== 'super_admin') {
      return sendError(res, 'Akses ditolak untuk pesanan ini.', 403, 'FORBIDDEN_ORDER');
    }

    if (action === 'PICKED_UP') {
      await orderRef.update({
        orderStatus: 'PICKED_UP',
        pickedUpAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      await logActivity(authCtx, 'order_picked_up',
        `Menjemput penumpang/paket order ${order.orderCode || orderId}.`,
        { targetType: 'order', targetId: orderId, metadata: { orderCode: order.orderCode || '' } });
      return sendSuccess(res, { orderId, orderStatus: 'PICKED_UP' }, 'Status diperbarui: Penumpang/Paket telah dijemput.');
    }

    if (action === 'ON_THE_WAY') {
      await orderRef.update({
        orderStatus: 'ON_THE_WAY',
        updatedAt: FieldValue.serverTimestamp()
      });
      await logActivity(authCtx, 'order_on_the_way',
        `Mulai mengantar order ${order.orderCode || orderId}.`,
        { targetType: 'order', targetId: orderId, metadata: { orderCode: order.orderCode || '' } });
      return sendSuccess(res, { orderId, orderStatus: 'ON_THE_WAY' }, 'Dalam perjalanan menuju titik tujuan.');
    }

    if (action === 'COMPLETE') {
      if (order.orderStatus === 'COMPLETED') {
        return sendError(res, 'Pesanan sudah selesai.', 400, 'ALREADY_COMPLETED');
      }
      await completeOrderAndSettleWallets(orderRef, order, drvRef, '');
      await logActivity(authCtx, 'order_completed',
        `Menyelesaikan order ${order.orderCode || orderId}.`,
        { targetType: 'order', targetId: orderId, metadata: { orderCode: order.orderCode || '', serviceType: order.serviceType || '' } });
      return sendSuccess(res, { orderId, orderStatus: 'COMPLETED' }, 'Pesanan selesai! Saldo dompet telah diperbarui.');
    }

    return sendError(res, 'Aksi alur order driver tidak valid.', 400, 'INVALID_ACTION');
  }
};

/**
 * Penyelesaian Keuangan Dua Dompet (Dompet Kredit & Dompet Tunai)
 * - Jika order CASH: driver terima tunai dari customer -> Dompet Kredit dipotong komisi aplikasi.
 * - Jika order TF / QRIS: uang sudah masuk ke ReangJek -> Dompet Tunai driver ditambah bersih + extraFee.
 */
async function completeOrderAndSettleWallets(orderRef, order, drvRef, podPhotoUrl) {
  const appCommission = Number(order.appCommission || 0);
  const driverNet = Number(order.driverNetEarning || 0) + Number(order.extraFee || 0);
  const isCash = String(order.paymentMethod || '').toUpperCase() === 'CASH';

  await orderRef.update({
    orderStatus: 'COMPLETED',
      status: 'completed',
    paymentStatus: isCash ? 'PAID_CASH' : order.paymentStatus,
    podPhotoUrl: podPhotoUrl || order.podPhotoUrl || '',
    completedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  });

  const walletUpdates = {
    totalTrips: FieldValue.increment(1),
    diamondPoints: FieldValue.increment(15), // Poin insentif berlian harian driver
    updatedAt: FieldValue.serverTimestamp()
  };

  if (isCash) {
    // Potong deposit komisi aplikasi dari Dompet Kredit
    walletUpdates.creditBalance = FieldValue.increment(-appCommission);
  } else {
    // Tambahkan pendapatan bersih non-tunai (TF/QRIS) ke Dompet Tunai (bisa di-Cash Out)
    walletUpdates.cashBalance = FieldValue.increment(driverNet);
  }

  await drvRef.set(walletUpdates, { merge: true });

  // Jika order Resto non-tunai (TF/QRIS), tambahkan subtotal makanan ke saldo Resto
  if (!isCash && order.restoId && Number(order.itemsSubtotal || 0) > 0) {
    await db.collection('resto_profiles').doc(order.restoId).set(
      { balance: FieldValue.increment(Number(order.itemsSubtotal || 0)) },
      { merge: true }
    );
  }
}
