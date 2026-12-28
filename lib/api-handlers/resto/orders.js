const { db, FieldValue } = require('../_lib/firebaseAdmin');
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

/**
 * Manajemen Antrean Order Dapur Resto / Merchant Indramayu
 * GET  /api/resto/orders -> Ambil profil toko & daftar pesanan masuk/aktif/selesai untuk resto ini
 * POST /api/resto/orders -> action: ACCEPT_ORDER | REJECT_ORDER | MARK_READY | ADD_PREP_TIME | RATE_DRIVER
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['resto', 'lapak_umkm', 'super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'resto_orders', maxRequests: 70, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  // Cari atau inisialisasi profil resto milik ownerUid
  const restoQuery = await db.collection('resto_profiles').where('ownerUid', '==', authCtx.uid).limit(1).get();
  let restoDocRef = null;
  let restoData = null;

  if (restoQuery.empty && authCtx.user.role === 'lapak_umkm') {
    // Lapak tidak dibuatkan profil resto diam-diam: profil lapak harus
    // lewat REGISTER_LAPAK / ADMIN_CREATE_LAPAK (komisi 8%, pending).
    return sendError(res, 'Profil Lapak UMKM belum ditemukan. Daftarkan lapak dulu.', 404, 'LAPAK_NOT_FOUND');
  }

  if (restoQuery.empty) {
    restoDocRef = db.collection('resto_profiles').doc();
    restoData = {
      restoId: restoDocRef.id,
      ownerUid: authCtx.uid,
      name: authCtx.user.name ? `Dapur ${authCtx.user.name}` : 'Mitra Kuliner Indramayu',
      category: 'Kuliner Khas Indramayu',
      address: 'Kabupaten Indramayu',
      lat: -6.3264,
      lng: 108.3200,
      isOpen: true,
      busyMode: false,
      openHours: '08:00 - 21:00',
      promoText: '',
      balance: 0,
      rating: 5.0,
      createdAt: FieldValue.serverTimestamp()
    };
    await restoDocRef.set(restoData);
  } else {
    restoDocRef = restoQuery.docs[0].ref;
    restoData = { restoId: restoQuery.docs[0].id, ...restoQuery.docs[0].data() };
  }

  if (req.method === 'GET') {
    const ordersSnap = await db.collection('orders')
      .where('restoId', '==', restoData.restoId)
      .limit(50)
      .get();

    // Privasi: resto/lapak TIDAK menerima nomor HP/email pembeli, alamat antar
    // persis, atau bukti bayar. Hanya yang perlu untuk masak + serah driver.
    const orders = ordersSnap.docs
      .map((d) => {
        const o = d.data() || {};
        const firstName = String(o.customerName || 'Pembeli').trim().split(/\s+/)[0];
        return {
          orderId: d.id,
          orderCode: o.orderCode || '',
          serviceType: o.serviceType || '',
          orderStatus: o.orderStatus || o.status || '',
          kitchenReady: Boolean(o.kitchenReady),
          customerFirstName: firstName,
          items: Array.isArray(o.items) ? o.items : [],
          itemsSubtotal: Number(o.itemsSubtotal || 0),
          deliveryFee: Number(o.deliveryFee || 0),
          totalAmount: Number(o.totalAmount || 0),
          paymentMethod: o.paymentMethod || 'cash',
          paymentStatus: o.paymentStatus || '',
          notes: o.notes || '',
          driverId: o.driverId || null,
          createdAt: o.createdAt || null,
          updatedAt: o.updatedAt || null
        };
      })
      .sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));

    return sendSuccess(res, {
      resto: restoData,
      orders
    });
  }

  if (req.method === 'POST') {
    if (['resto', 'lapak_umkm'].includes(authCtx.user.role) && ['pending', 'rejected'].includes(authCtx.user.verificationStatus)) {
      return sendError(res, authCtx.user.role === 'lapak_umkm'
        ? 'Lapak UMKM Anda belum terverifikasi super admin.'
        : 'Akun resto Anda belum terverifikasi super admin. Hubungi Admin Operasional Indramayu.',
        403, authCtx.user.role === 'lapak_umkm' ? 'LAPAK_NOT_VERIFIED' : 'RESTO_NOT_VERIFIED');
    }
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
    if (order.restoId !== restoData.restoId && authCtx.user.role !== 'super_admin') {
      return sendError(res, 'Pesanan ini bukan milik resto Anda.', 403, 'FORBIDDEN_RESTO_ORDER');
    }

    if (action === 'ACCEPT_ORDER') {
      if (order.paymentMethod === 'transfer' && order.paymentStatus !== 'paid_verified') {
        return sendError(res, 'Pembayaran transfer belum disetujui admin. Tunggu lunas dulu.', 400, 'TRANSFER_NOT_VERIFIED');
      }
      if (order.orderStatus !== 'WAITING_RESTO') {
        return sendError(res, 'Status pesanan sudah diproses sebelumnya.', 400, 'INVALID_ORDER_STATE');
      }

      // Setelah resto menerima pesanan, status menjadi SEARCHING_DRIVER agar driver langsung menjemput
      await orderRef.update({
        orderStatus: 'SEARCHING_DRIVER',
        restoAcceptedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });

      await logActivity(authCtx, 'resto_order_accepted',
        `Restoran menerima order ${order.orderCode || orderId}.`,
        { targetType: 'order', targetId: orderId, metadata: { orderCode: order.orderCode || '', restoId: restoData.restoId } });
      return sendSuccess(
        res,
        { orderId, orderStatus: 'SEARCHING_DRIVER' },
        'Pesanan diterima dapur! Sistem otomatis memanggil mitra driver terdekat.'
      );
    }

    if (action === 'ADD_PREP_TIME') {
      const minutes = Math.max(1, Math.min(60, Math.round(Number(body.minutes || 5))));
      const current = Number(order.prepMinutes || 15);
      await orderRef.update({
        prepMinutes: current + minutes,
        prepExtendedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      return sendSuccess(res, { orderId, prepMinutes: current + minutes },
        `Waktu memasak ditambah ${minutes} menit.`);
    }

    if (action === 'RATE_DRIVER') {
      const stars = Math.max(1, Math.min(5, Math.round(Number(body.rating || 5))));
      if (order.restoRatingForDriver != null) {
        return sendError(res, 'Driver untuk pesanan ini sudah dinilai.', 400, 'ALREADY_RATED');
      }
      await orderRef.update({
        restoRatingForDriver: stars,
        restoRatedDriverAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      return sendSuccess(res, { orderId, rating: stars }, 'Rating driver tersimpan.');
    }

    if (action === 'MARK_READY') {
      if (order.paymentMethod === 'transfer' && order.paymentStatus !== 'paid_verified') {
        return sendError(res, 'Pembayaran transfer belum disetujui admin.', 400, 'TRANSFER_NOT_VERIFIED');
      }
      await orderRef.update({
        kitchenReady: true,
        kitchenReadyAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });

      await logActivity(authCtx, 'resto_order_ready',
        `Restoran menandai order ${order.orderCode || orderId} siap diambil driver.`,
        { targetType: 'order', targetId: orderId, metadata: { orderCode: order.orderCode || '', restoId: restoData.restoId } });
      return sendSuccess(res, { orderId, kitchenReady: true }, 'Pesanan ditandai SIAP DIAMBIL oleh driver.');
    }

    if (action === 'REJECT_ORDER') {
      if (!['WAITING_RESTO', 'SEARCHING_DRIVER'].includes(order.orderStatus)) {
        return sendError(res, 'Pesanan yang sudah diambil driver tidak bisa ditolak langsung.', 400, 'CANNOT_REJECT');
      }

      const reason = sanitizeText(body.reason || 'Stok menu habis / Dapur tutup sementara', 150);
      await orderRef.update({
        orderStatus: 'REJECTED',
        cancelReason: reason,
        updatedAt: FieldValue.serverTimestamp()
      });

      await logActivity(authCtx, 'resto_order_rejected',
        `Restoran menolak order ${order.orderCode || orderId}. Alasan: ${reason}`,
        { targetType: 'order', targetId: orderId, metadata: { orderCode: order.orderCode || '', restoId: restoData.restoId } });
      return sendSuccess(res, { orderId, orderStatus: 'REJECTED' }, 'Pesanan telah ditolak.');
    }

    return sendError(res, 'Aksi dapur resto tidak valid.', 400, 'INVALID_ACTION');
  }
};
