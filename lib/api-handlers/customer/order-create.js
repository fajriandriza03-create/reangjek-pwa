const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const {
  isInsideIndramayu,
  estimateRoadDistanceKm,
  calculateServiceFare,
  INDRAMAYU_POIS
} = require('../_lib/geoIndramayu');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText,
  sanitizeNumber
} = require('../_lib/responseHelper');

const ALLOWED_SERVICES = [
  'REANG_BIKE',
  'REANG_CAR',
  'REANG_CAR_XL',
  'REANG_CAR_HEMAT',
  'REANG_RAMAH',
  'REANG_RENT',
  'REANG_FOOD',
  'REANG_MART',
  'REANG_JASTIP',
  'REANG_EXPRESS',
  'REANG_EXPRESS_CAR'
];

const ALLOWED_PAYMENTS = ['CASH', 'TF', 'QRIS'];

/**
 * Kalkulasi Estimasi Tarif & Pembuatan Pesanan Semua Layanan ReangJek
 * GET  /api/customer/order-create -> Ambil POI Indramayu, daftar Resto aktif, & info metode bayar QRIS/TF
 * POST /api/customer/order-create -> action='QUOTE' (hitung ongkir) atau action='CREATE' (buat pesanan)
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['customer', 'super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'cust_order_create', maxRequests: 35, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  const settingsSnap = await db.collection('system_settings').doc('master').get();
  const masterSettings = settingsSnap.exists ? settingsSnap.data() : {};

  if (req.method === 'GET') {
    const restosSnap = await db.collection('resto_profiles').where('isOpen', '==', true).limit(50).get();
    const restos = restosSnap.docs.map((d) => ({ restoId: d.id, ...d.data() }));

    const menusSnap = await db.collection('menus').where('isAvailable', '==', true).limit(200).get();
    const menus = menusSnap.docs.map((d) => ({ menuId: d.id, ...d.data() }));

    const activeBanks = (masterSettings.bankAccounts || []).filter((b) => b.isActive);

    return sendSuccess(res, {
      pois: INDRAMAYU_POIS,
      restos,
      menus,
      paymentConfig: {
        qrisImageUrl: masterSettings.qrisImageUrl || '',
        qrisMerchantName: masterSettings.qrisMerchantName || 'REANGJEK INDRAMAYU',
        bankAccounts: activeBanks
      }
    });
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const action = body.action === 'QUOTE' ? 'QUOTE' : 'CREATE';
    const serviceType = sanitizeText(body.serviceType || 'REANG_BIKE', 30);

    if (!ALLOWED_SERVICES.includes(serviceType)) {
      return sendError(res, 'Jenis layanan ReangJek tidak valid.', 400, 'INVALID_SERVICE');
    }

    const pickup = body.pickup || {};
    const dropoff = body.dropoff || {};

    if (!isInsideIndramayu(pickup.lat, pickup.lng)) {
      return sendError(res, 'Titik penjemputan berada di luar wilayah Kabupaten Indramayu.', 400, 'PICKUP_OUT_OF_BOUNDS');
    }

    if (serviceType !== 'REANG_RENT' && !isInsideIndramayu(dropoff.lat, dropoff.lng)) {
      return sendError(res, 'Titik tujuan berada di luar wilayah Kabupaten Indramayu.', 400, 'DROPOFF_OUT_OF_BOUNDS');
    }

    const stops = Array.isArray(body.stops)
      ? body.stops
          .filter((s) => isInsideIndramayu(s.lat, s.lng))
          .slice(0, 3)
          .map((s) => ({
            address: sanitizeText(s.address || 'Titik Singgah Indramayu', 180),
            lat: Number(s.lat),
            lng: Number(s.lng)
          }))
      : [];

    const routePoints =
      serviceType === 'REANG_RENT'
        ? [{ lat: Number(pickup.lat), lng: Number(pickup.lng) }]
        : [
            { lat: Number(pickup.lat), lng: Number(pickup.lng) },
            ...stops,
            { lat: Number(dropoff.lat), lng: Number(dropoff.lng) }
          ];

    const distanceKm = serviceType === 'REANG_RENT' ? 0 : estimateRoadDistanceKm(routePoints);
    const fareCalc = calculateServiceFare(serviceType, distanceKm, masterSettings.tariffs || {}, {
      deliveryMode: sanitizeText(body.deliveryMode || 'INSTANT', 20),
      rentHours: sanitizeNumber(body.rentHours, 1, 1, 24)
    });

    // Hitung subtotal item belanja / makanan / estimasi jastip
    let itemsSubtotal = 0;
    const sanitizedItems = [];
    if (Array.isArray(body.items)) {
      for (const rawItem of body.items.slice(0, 30)) {
        const qty = sanitizeNumber(rawItem.qty, 1, 1, 99);
        const price = sanitizeNumber(rawItem.price, 0, 0, 10000000);
        itemsSubtotal += qty * price;
        sanitizedItems.push({
          menuId: sanitizeText(rawItem.menuId || '', 60),
          name: sanitizeText(rawItem.name || 'Item Pesanan', 100),
          variant: sanitizeText(rawItem.variant || '', 80),
          qty,
          price
        });
      }
    }

    if (serviceType === 'REANG_JASTIP' && itemsSubtotal === 0) {
      itemsSubtotal = sanitizeNumber(body.estimatedGoodsPrice, 0, 0, 5000000);
    }

    const totalAmount = itemsSubtotal + fareCalc.deliveryFare + fareCalc.platformFee;

    const quoteSummary = {
      serviceType,
      distanceKm: fareCalc.distanceKm,
      itemsSubtotal,
      deliveryFare: fareCalc.deliveryFare,
      platformFee: fareCalc.platformFee,
      appCommission: fareCalc.appCommission,
      driverNetEarning: fareCalc.driverNetEarning,
      totalAmount
    };

    if (action === 'QUOTE') {
      return sendSuccess(res, quoteSummary, 'Estimasi tarif ReangJek berhasil dihitung.');
    }

    // Action === 'CREATE'
    const paymentMethod = sanitizeText(body.paymentMethod || 'CASH', 10).toUpperCase();
    if (!ALLOWED_PAYMENTS.includes(paymentMethod)) {
      return sendError(res, 'Metode pembayaran hanya mendukung CASH, TF, atau QRIS.', 400, 'INVALID_PAYMENT_METHOD');
    }

    const isCash = paymentMethod === 'CASH';
    const restoId = sanitizeText(body.restoId || '', 80);
    let restoOwnerUid = '';
    let restoName = '';

    if (restoId) {
      const restoSnap = await db.collection('resto_profiles').doc(restoId).get();
      if (restoSnap.exists) {
        const rData = restoSnap.data();
        restoOwnerUid = rData.ownerUid || '';
        restoName = rData.name || '';
      }
    }

    // Penentuan status awal berdasarkan metode pembayaran
    let initialOrderStatus = 'AWAITING_PAYMENT';
    if (isCash) {
      initialOrderStatus = restoId && ['REANG_FOOD', 'REANG_MART'].includes(serviceType)
        ? 'WAITING_RESTO'
        : 'SEARCHING_DRIVER';
    }

    const orderRef = db.collection('orders').doc();
    const orderPayload = {
      orderId: orderRef.id,
      serviceType,
      deliveryMode: sanitizeText(body.deliveryMode || 'INSTANT', 20),
      scheduledTime: sanitizeText(body.scheduledTime || '', 40),
      rentHours: sanitizeNumber(body.rentHours, 1, 1, 24),
      customerUid: authCtx.uid,
      customerName: authCtx.user.name || 'Warga Indramayu',
      customerPhone: authCtx.user.phone || '',
      driverUid: null,
      driverSnapshot: null,
      restoId: restoId || null,
      restoOwnerUid: restoOwnerUid || null,
      restoName: restoName || null,
      pickup: {
        address: sanitizeText(pickup.address || 'Titik Jemput Indramayu', 200),
        landmarkNote: sanitizeText(pickup.landmarkNote || '', 150),
        lat: Number(pickup.lat),
        lng: Number(pickup.lng)
      },
      dropoff: serviceType === 'REANG_RENT'
        ? { address: `Sewa Mobil ${sanitizeNumber(body.rentHours, 1, 1, 24)} Jam Area Indramayu`, lat: Number(pickup.lat), lng: Number(pickup.lng) }
        : {
            address: sanitizeText(dropoff.address || 'Titik Tujuan Indramayu', 200),
            lat: Number(dropoff.lat),
            lng: Number(dropoff.lng)
          },
      stops,
      items: sanitizedItems,
      packageDetail: sanitizeText(body.packageDetail || '', 200),
      notes: sanitizeText(body.notes || '', 250),
      distanceKm: fareCalc.distanceKm,
      itemsSubtotal,
      fare: fareCalc.deliveryFare,
      extraFee: 0,
      platformFee: fareCalc.platformFee,
      appCommission: fareCalc.appCommission,
      driverNetEarning: fareCalc.driverNetEarning,
      totalAmount,
      paymentMethod,
      paymentStatus: isCash ? 'CASH_ON_DELIVERY' : 'UNPAID',
      paymentProofUrl: '',
      orderStatus: initialOrderStatus,
      podPhotoUrl: '',
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    };

    await orderRef.set(orderPayload);

    return sendSuccess(
      res,
      {
        orderId: orderRef.id,
        order: orderPayload
      },
      isCash
        ? 'Pesanan ReangJek dibuat! Sistem sedang mencari mitra terdekat di Indramayu.'
        : 'Pesanan dibuat! Silakan unggah bukti pembayaran TF/QRIS untuk validasi.'
    );
  }
};
