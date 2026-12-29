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
const {
  canonicalStatusOf, driverIdOf, statusPatch, cleanupPatch, legacyOrderStatusOf
} = require('../shared/order-status');
const { releasePromoInTransaction } = require('../shared/promos');
// Lepas kuota kupon sekali saja di transaksi pembatalan (flag
// promoReleasedAt di order menjaga jalur batal lain tidak melepas lagi).
async function promoReleasePatch(tx, order) {
  if (!order || !order.promoId || !order.promoCollection ||
      order.promoReleasedAt) return {};
  await releasePromoInTransaction(tx, db, FieldValue, {
    promoCollection: order.promoCollection,
    promoId: order.promoId,
    discountAmount: order.discountAmount,
    discountBearer: order.discountBearer
  });
  return { promoReleasedAt: FieldValue.serverTimestamp() };
}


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
        const st = canonicalStatusOf(o);
        const firstName = String(o.customerName || 'Pembeli').trim().split(/\s+/)[0];
        return {
          orderId: d.id,
          orderCode: o.orderCode || '',
          serviceType: o.serviceType || '',
          // status kanonis satu-satunya sumber; orderStatus hanya turunan
          // untuk UI resto/lapak lama, tidak disimpan di dokumen.
          status: st,
          orderStatus: legacyOrderStatusOf(st, o),
          kitchenReady: Boolean(o.kitchenReady),
          customerFirstName: firstName,
          items: Array.isArray(o.items) ? o.items : [],
          itemsSubtotal: Number(o.itemsSubtotal || 0),
          deliveryFee: Number(o.deliveryFee || 0),
          totalAmount: Number(o.totalAmount || 0),
          paymentMethod: o.paymentMethod || 'cash',
          paymentStatus: o.paymentStatus || '',
          notes: String(o.notes || '').replace(/(?:\+?62[\s.\-]?|0)8(?:[\s.\-]?\d){7,12}/g, '[disaring]'),
          driverId: driverIdOf(o),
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

    // Semua aksi dapur membaca status kanonis dan menulis lewat
    // statusPatch/cleanupPatch: field lama orderStatus/driverUid dihapus,
    // tidak ada sumber status kedua. Transaksi untuk aksi yang mengubah
    // status supaya dua ketukan / balapan dengan driver tidak dobel.
    const fail = (code, message, http) => {
      const e = new Error(message); e.code = code; e.http = http || 400; throw e;
    };
    const checkTransferPaid = (o) => {
      if (o.paymentMethod === 'transfer' && o.paymentStatus !== 'paid_verified') {
        fail('TRANSFER_NOT_VERIFIED',
          'Pembayaran transfer belum disetujui admin. Tunggu lunas dulu.');
      }
    };
    const checkOwnership = (o) => {
      if (o.restoId !== restoData.restoId && authCtx.user.role !== 'super_admin') {
        fail('FORBIDDEN_RESTO_ORDER', 'Pesanan ini bukan milik resto Anda.', 403);
      }
    };

    try {
      if (action === 'ACCEPT_ORDER') {
        // waiting_resto -> searching_driver: tawaran driver langsung muncul.
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(orderRef);
          if (!snap.exists) fail('ORDER_NOT_FOUND', 'Pesanan tidak ditemukan.', 404);
          const fresh = snap.data() || {};
          checkOwnership(fresh);
          checkTransferPaid(fresh);
          if (canonicalStatusOf(fresh) !== 'waiting_resto') {
            fail('INVALID_ORDER_STATE', 'Status pesanan sudah diproses sebelumnya.');
          }
          tx.update(orderRef, {
            ...statusPatch('searching_driver', FieldValue, fresh),
            restoAcceptedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          });
        });

        await logActivity(authCtx, 'resto_order_accepted',
          `Restoran menerima order ${order.orderCode || orderId}.`,
          { targetType: 'order', targetId: orderId, metadata: { orderCode: order.orderCode || '', restoId: restoData.restoId } });
        return sendSuccess(
          res,
          { orderId, status: 'searching_driver', orderStatus: legacyOrderStatusOf('searching_driver') },
          'Pesanan diterima dapur! Sistem otomatis memanggil mitra driver terdekat.'
        );
      }

      if (action === 'ADD_PREP_TIME') {
        // Tambah waktu masak hanya selagi dapur masih menyiapkan order.
        const st = canonicalStatusOf(order);
        if (!['waiting_resto', 'searching_driver', 'driver_assigned', 'driver_arrived'].includes(st)) {
          return sendError(res, 'Waktu memasak hanya bisa ditambah selagi pesanan disiapkan dapur.', 400, 'INVALID_ORDER_STATE');
        }
        const minutes = Math.max(1, Math.min(60, Math.round(Number(body.minutes || 5))));
        const current = Number(order.prepMinutes || 15);
        await orderRef.update({
          ...cleanupPatch(order, FieldValue),
          prepMinutes: order.prepMinutes == null ? current + minutes : FieldValue.increment(minutes),
          prepExtendedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });
        return sendSuccess(res, { orderId, status: st, prepMinutes: current + minutes },
          `Waktu memasak ditambah ${minutes} menit.`);
      }

      if (action === 'RATE_DRIVER') {
        // Nilai driver hanya setelah driver mengambil/mengantar order ini.
        const st = canonicalStatusOf(order);
        if (!driverIdOf(order) || !['picked_up', 'on_the_way', 'completed'].includes(st)) {
          return sendError(res, 'Driver baru bisa dinilai setelah mengambil pesanan dari dapur.', 400, 'INVALID_ORDER_STATE');
        }
        const stars = Math.max(1, Math.min(5, Math.round(Number(body.rating || 5))));
        if (order.restoRatingForDriver != null) {
          return sendError(res, 'Driver untuk pesanan ini sudah dinilai.', 400, 'ALREADY_RATED');
        }
        await orderRef.update({
          ...cleanupPatch(order, FieldValue),
          restoRatingForDriver: stars,
          restoRatedDriverAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });
        return sendSuccess(res, { orderId, rating: stars }, 'Rating driver tersimpan.');
      }

      if (action === 'MARK_READY') {
        // Serah terima dapur: tandai kitchenReady saja, status TIDAK lompat.
        // Hanya order yang sudah diterima dapur.
        let st;
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(orderRef);
          if (!snap.exists) fail('ORDER_NOT_FOUND', 'Pesanan tidak ditemukan.', 404);
          const fresh = snap.data() || {};
          checkOwnership(fresh);
          checkTransferPaid(fresh);
          st = canonicalStatusOf(fresh);
          if (!['searching_driver', 'driver_assigned', 'driver_arrived'].includes(st)) {
            fail('INVALID_ORDER_STATE',
              'Pesanan belum diterima dapur atau sudah selesai, tidak bisa ditandai siap.');
          }
          tx.update(orderRef, {
            ...statusPatch(st, FieldValue, fresh),
            kitchenReady: true,
            kitchenReadyAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          });
        });

        await logActivity(authCtx, 'resto_order_ready',
          `Restoran menandai order ${order.orderCode || orderId} siap diambil driver.`,
          { targetType: 'order', targetId: orderId, metadata: { orderCode: order.orderCode || '', restoId: restoData.restoId } });
        return sendSuccess(res,
          { orderId, status: st, orderStatus: legacyOrderStatusOf(st, order), kitchenReady: true },
          'Pesanan ditandai SIAP DIAMBIL oleh driver.');
      }

      if (action === 'REJECT_ORDER') {
        // Tolak hanya sebelum driver mengambil order. Status kanonis
        // `cancelled` (terbaca batal oleh pelanggan); cancelledBy resto/
        // lapak membuat turunan orderStatus terbaca REJECTED di dapur.
        const reason = sanitizeText(body.reason || 'Stok menu habis / Dapur tutup sementara', 150);
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(orderRef);
          if (!snap.exists) fail('ORDER_NOT_FOUND', 'Pesanan tidak ditemukan.', 404);
          const fresh = snap.data() || {};
          checkOwnership(fresh);
          const st = canonicalStatusOf(fresh);
          if (!['waiting_resto', 'searching_driver'].includes(st) || driverIdOf(fresh)) {
            fail('CANNOT_REJECT',
              'Pesanan yang sudah diambil driver tidak bisa ditolak langsung.');
          }
          const promoPatch = await promoReleasePatch(tx, fresh);
          tx.update(orderRef, {
            ...promoPatch,
            ...statusPatch('cancelled', FieldValue, fresh),
            cancelledBy: authCtx.user.role === 'lapak_umkm' ? 'lapak_umkm' : 'resto',
            cancelReason: reason,
            cancelledAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          });
        });

        await logActivity(authCtx, 'resto_order_rejected',
          `Restoran menolak order ${order.orderCode || orderId}. Alasan: ${reason}`,
          { targetType: 'order', targetId: orderId, metadata: { orderCode: order.orderCode || '', restoId: restoData.restoId } });
        return sendSuccess(res,
          { orderId, status: 'cancelled', orderStatus: 'REJECTED' },
          'Pesanan telah ditolak.');
      }
    } catch (err) {
      if (err && err.code && err.http) return sendError(res, err.message, err.http, err.code);
      throw err;
    }

    return sendError(res, 'Aksi dapur resto tidak valid.', 400, 'INVALID_ACTION');
  }
};
