const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText, validateSafeImageDataUrl } = require('../_lib/securityGuard');

const SERVICE_MAP = {
  reangbike: { name: 'ReangBike (Ojek Motor)', baseFare: 6000, perKm: 2500 },
  reangcar: { name: 'ReangCar (Mobil)', baseFare: 12000, perKm: 4500 },
  reangfood: { name: 'ReangFood (Pesan Makan)', baseFare: 7000, perKm: 2500 },
  reangjastip: { name: 'ReangJastip (Titip Beli)', baseFare: 8000, perKm: 3000 },
  reangexpress: { name: 'ReangExpress (Kirim Paket)', baseFare: 7000, perKm: 2500 }
};

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  const { uid, user } = authCtx;

  try {
    const body = req.body || {};
    const serviceType = sanitizeText(body.serviceType, 30).toLowerCase();
    const svc = SERVICE_MAP[serviceType];
    if (!svc) {
      return sendError(res, 'Jenis layanan tidak valid.', 400, 'INVALID_SERVICE');
    }

    const pickupAddr = sanitizeText(body.pickup?.address || body.pickupAddress, 250);
    const dropoffAddr = sanitizeText(body.dropoff?.address || body.dropoffAddress, 250);
    if (!pickupAddr || !dropoffAddr) {
      return sendError(res, 'Alamat jemput dan tujuan wajib diisi.', 400, 'ADDRESS_REQUIRED');
    }

    const distanceKm = Math.max(0.5, Math.min(100, Number(body.distanceKm || 2)));
    const calcFare = Math.round(svc.baseFare + distanceKm * svc.perKm);
    const totalAmount = Math.max(5000, Number(body.totalAmount || calcFare));

    const paymentMethod = body.paymentMethod === 'qris' ? 'qris' : 'cash';
    let paymentProofUrl = null;
    if (paymentMethod === 'qris' && body.paymentProofUrl) {
      const imgCheck = validateSafeImageDataUrl(body.paymentProofUrl);
      if (!imgCheck.valid) {
        return sendError(res, imgCheck.error, 400, 'INVALID_PROOF_IMAGE');
      }
      paymentProofUrl = imgCheck.cleanDataUrl;
    }

    // Sanitasi stops untuk ReangJastip atau item belanja
    let cleanStops = [];
    if (Array.isArray(body.stops)) {
      cleanStops = body.stops.slice(0, 3).map((st, idx) => ({
        storeName: sanitizeText(st.storeName || `Toko ${idx + 1}`, 100),
        address: sanitizeText(st.address || pickupAddr, 220),
        lat: Number(st.lat || body.pickup?.lat || -6.3275),
        lng: Number(st.lng || body.pickup?.lng || 108.3249),
        items: Array.isArray(st.items)
          ? st.items.slice(0, 20).map(it => ({
              name: sanitizeText(it.name, 100),
              qty: Math.max(1, Math.min(99, Number(it.qty || 1))),
              estPrice: Math.max(0, Number(it.estPrice || 0))
            }))
          : [],
        status: idx === 0 ? 'in_progress' : 'pending',
        actualSpentAmount: 0,
        receiptVerified: false
      }));
    }

    // Sanitasi item makanan untuk ReangFood
    let cleanFoodItems = [];
    if (Array.isArray(body.items)) {
      cleanFoodItems = body.items.slice(0, 30).map(it => ({
        name: sanitizeText(it.name, 100),
        qty: Math.max(1, Math.min(99, Number(it.qty || 1))),
        price: Math.max(0, Number(it.price || 0))
      }));
    }

    const orderDoc = {
      customerId: uid,
      customerName: sanitizeText(body.customerName || user.name || 'Warga Indramayu', 80),
      customerPhone: sanitizeText(body.customerPhone || user.phone || '', 25),
      serviceType,
      serviceName: svc.name,
      pickup: {
        address: pickupAddr,
        lat: Number(body.pickup?.lat || -6.3275),
        lng: Number(body.pickup?.lng || 108.3249)
      },
      dropoff: {
        address: dropoffAddr,
        lat: Number(body.dropoff?.lat || -6.3320),
        lng: Number(body.dropoff?.lng || 108.3295)
      },
      distanceKm,
      totalAmount,
      finalGrandTotal: totalAmount,
      notes: sanitizeText(body.notes, 300),
      recipientName: sanitizeText(body.recipientName, 80),
      recipientPhone: sanitizeText(body.recipientPhone, 25),
      packageType: sanitizeText(body.packageType, 80),
      items: cleanFoodItems,
      stops: cleanStops,
      paymentMethod,
      paymentStatus: paymentMethod === 'qris' ? (paymentProofUrl ? 'proof_uploaded' : 'unpaid') : 'cash_on_delivery',
      paymentProofUrl,
      // Langsung masuk radar driver agar segera diterima mitra driver terdekat
      status: 'searching_driver',
      driverId: null,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    };

    const ref = await db.collection('orders').add(orderDoc);
    return sendSuccess(res, {
      orderId: ref.id,
      order: { id: ref.id, ...orderDoc }
    }, 201);
  } catch (err) {
    return sendError(res, err.message || 'Gagal membuat pesanan.', 500, 'ORDER_CREATE_ERROR');
  }
};
