const crypto = require('crypto');
const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { logActivity, rupiah } = require('../shared/activity-log');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText, validateSafeImageDataUrl } = require('../_lib/securityGuard');
const { validateMenuItems } = require('../shared/menu-price');
const { allocateQrisCode } = require('../shared/qris-code');
const { isValidCoord, rawHaversineKm, quote: rideQuote, serviceKind, normalizeService, normalizePackageSize } = require('../shared/ride-fare');

// Saring nomor HP dari catatan bebas (pola sama keluarga chat): nomor
// Indonesia 08xx / +62 8xx dengan spasi/titik/strip diganti [disaring],
// supaya kontak pribadi tidak bocor lewat notes ke driver/resto.
function filterPhoneFromNotes(text) {
  return String(text || '').replace(/(?:\+?62[\s.\-]?|0)8(?:[\s.\-]?\d){7,12}/g, '[disaring]');
}
function containsPhone(text) {
  return /(?:\+?62[\s.\-]?|0)8(?:[\s.\-]?\d){7,12}/.test(String(text || ''));
}

// --- Tahap 4: jastip / belanja / paket ---------------------------------
// Batas wajar nilai belanjaan titipan/kebutuhan yang boleh dideklarasikan
// pelanggan (bukan harga dari katalog; ditandai estimasi/batas maksimum).
const MAX_SHOPPING_AMOUNT = 5000000;
const MAX_PACKAGE_WEIGHT_KG = 20;

function cleanShoppingList(rawList, maxItems) {
  if (!Array.isArray(rawList) || rawList.length < 1 || rawList.length > maxItems) {
    return { error: `Daftar belanjaan wajib diisi 1-${maxItems} item.` };
  }
  const items = [];
  for (const it of rawList) {
    const rawName = typeof it === 'string' ? it : (it?.name || it?.text || it?.item || '');
    const name = filterPhoneFromNotes(sanitizeText(rawName, 120)).trim();
    if (!name || name === '[disaring]') {
      return { error: 'Setiap item belanjaan wajib berupa teks yang jelas (tanpa nomor HP).' };
    }
    const qtyRaw = typeof it === 'object' && it ? (it.qty ?? it.quantity ?? 1) : 1;
    const qty = Math.max(1, Math.min(99, Math.round(Number(qtyRaw) || 1)));
    const estPrice = typeof it === 'object' && it
      ? Math.max(0, Math.min(2000000, Math.round(Number(it.estPrice ?? it.estimatedPrice ?? 0) || 0)))
      : 0;
    items.push({ name, qty, estPrice });
  }
  return { items };
}

function firstAmount(body, keys) {
  for (const k of keys) {
    if (body[k] !== undefined && body[k] !== null && body[k] !== '') {
      const n = Math.round(Number(body[k]));
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

function hashDeliveryCode(salt, code) {
  return crypto.createHash('sha256').update(`${salt}:${code}`).digest('hex');
}

const DEFAULT_PRICING = {
  reangbike: { name: 'ReangBike (Ojek Motor)', baseFare: 6000, perKm: 2500, minFare: 8000 },
  reangride: { name: 'ReangBike (Ojek Motor)', baseFare: 6000, perKm: 2500, minFare: 8000 },
  reangcar: { name: 'ReangCar (Taksi Mobil)', baseFare: 12000, perKm: 4500, minFare: 15000 },
  reangfood: { name: 'ReangFood (Kuliner)', baseFare: 7000, perKm: 2500, minFare: 8000 },
  reangmart: { name: 'ReangMart (Belanja Harian)', baseFare: 7000, perKm: 2500, minFare: 8000 },
  reangjastip: { name: 'ReangJastip (Titip Beli)', baseFare: 8000, perKm: 3000, minFare: 10000 },
  reangbelanja: { name: 'ReangBelanja (Belanja Kebutuhan)', baseFare: 7000, perKm: 2500, minFare: 8000 },
  reangexpress: { name: 'ReangExpress (Kirim Paket)', baseFare: 7000, perKm: 2500, minFare: 8000 }
};


async function getOfficialServiceRate(rawType) {
  const normalized = normalizeService(rawType);
  const baseCfg = DEFAULT_PRICING[normalized];
  if (!baseCfg) return null;

  try {
    const snap = await db.collection('settings').doc('pricing').get();
    if (snap.exists) {
      const d = snap.data() || {};
      const svcCfg = d[normalized] || d.rates?.[normalized];
      if (svcCfg) {
        return {
          normalizedType: normalized,
          name: baseCfg.name,
          baseFare: Math.max(3000, Number(svcCfg.baseFare || baseCfg.baseFare)),
          perKm: Math.max(1000, Number(svcCfg.perKm || baseCfg.perKm)),
          minFare: Math.max(5000, Number(svcCfg.minFare || baseCfg.minFare))
        };
      }
    }
  } catch (_) {}

  return { normalizedType: normalized, ...baseCfg };
}

async function validateCouponServerSide(rawCode, subtotalAmount, serviceType, restoId) {
  const code = sanitizeText(rawCode, 30).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  if (!code) return { applied: false, discount: 0, code: '' };

  let promoDoc = null;
  let promoCollection = '';
  for (const colName of ['promos', 'vouchers', 'coupons']) {
    const q = await db.collection(colName).where('code', '==', code).limit(1).get();
    if (!q.empty) {
      promoDoc = { id: q.docs[0].id, ...q.docs[0].data() };
      promoCollection = colName;
      break;
    }
  }

  if (!promoDoc || promoDoc.isActive === false) {
    return { error: 'Kode kupon tidak ditemukan atau sudah tidak aktif.' };
  }

  if (promoDoc.startsAt) {
    const startMs = promoDoc.startsAt._seconds ? promoDoc.startsAt._seconds * 1000 : Date.parse(promoDoc.startsAt);
    if (!Number.isNaN(startMs) && Date.now() < startMs) {
      return { error: 'Kode kupon belum mulai berlaku.' };
    }
  }

  const usageLimit = promoDoc.usageLimit != null ? Number(promoDoc.usageLimit) : null;
  if (usageLimit !== null && Number.isFinite(usageLimit) && Number(promoDoc.usedCount || 0) >= usageLimit) {
    return { error: 'Kode kupon sudah mencapai batas pemakaian.' };
  }

  if (promoDoc.expiresAt) {
    const expMs = promoDoc.expiresAt._seconds ? promoDoc.expiresAt._seconds * 1000 : Date.parse(promoDoc.expiresAt);
    if (!Number.isNaN(expMs) && Date.now() > expMs) {
      return { error: 'Kode kupon sudah kadaluarsa.' };
    }
  }

  if (promoDoc.serviceType && promoDoc.serviceType !== 'all' && promoDoc.serviceType !== serviceType) {
    return { error: 'Kode kupon tidak berlaku untuk layanan ini.' };
  }

  // Promo buatan resto/lapak hanya berlaku di tokonya sendiri.
  if (promoDoc.restoId && String(promoDoc.restoId) !== String(restoId || '')) {
    return { error: 'Kode kupon hanya berlaku di toko yang membuat promo ini.' };
  }

  const minOrder = Number(promoDoc.minOrder || promoDoc.minTransaction || 0);
  if (subtotalAmount < minOrder) {
    return { error: `Minimal transaksi kupon ini Rp ${minOrder.toLocaleString('id-ID')}.` };
  }

  let discount = 0;
  const val = Math.max(0, Number(promoDoc.discountValue || promoDoc.amount || 0));
  if (promoDoc.discountType === 'percent' || promoDoc.type === 'percent') {
    discount = Math.round((subtotalAmount * Math.min(100, val)) / 100);
    const maxDisc = Number(promoDoc.maxDiscount || 0);
    if (maxDisc > 0) discount = Math.min(discount, maxDisc);
  } else {
    discount = val;
  }

  discount = Math.min(discount, subtotalAmount);
  return { applied: true, discount, code, promoCollection, promoId: promoDoc.id };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendError(res, 'Method tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  const { uid, user } = authCtx;

  try {
    const body = req.body || {};

    // Cek anti-spam: jika customer sudah membatalkan >= 7 pesanan dalam 24 jam terakhir, tangguhkan order baru sementara
    const dayAgoMs = Date.now() - 24 * 60 * 60 * 1000;
    const cancelCheckSnap = await db.collection("orders")
      .where("customerId", "==", uid)
      .where("status", "==", "cancelled")
      .limit(10)
      .get();
    let recentCancels = 0;
    cancelCheckSnap.forEach(d => {
      const x = d.data() || {};
      if (x.cancelledBy === "customer" && x.cancelledAt && x.cancelledAt._seconds * 1000 >= dayAgoMs) {
        recentCancels++;
      }
    });
    if (recentCancels >= 7) {
      return sendError(res, "Akun Anda dibatasi sementara karena terlalu sering membatalkan pesanan (7x dalam 24 jam). Silakan coba lagi besok.", 429, "CANCEL_ABUSE_COOLDOWN");
    }

    const rawService = sanitizeText(body.serviceType || body.service || 'reangbike', 30).toLowerCase();
    const rateCfg = await getOfficialServiceRate(rawService);
    if (!rateCfg) {
      return sendError(res, 'Jenis layanan tidak valid.', 400, 'INVALID_SERVICE');
    }

    const kind = serviceKind(rateCfg.normalizedType); // 'jastip'|'belanja'|'paket'|null
    if (kind && !['customer', 'super_admin'].includes(user?.role || 'customer')) {
      return sendError(res, 'Hanya pelanggan yang bisa membuat pesanan ini.', 403, 'FORBIDDEN');
    }

    // --- Validasi khusus tahap 4 (sebelum hitung tarif) ---
    let tahap4 = null;
    if (kind === 'jastip' || kind === 'belanja') {
      const rawList = body.items || body.shoppingList || body.daftarBelanjaan ||
        body.belanjaan || body.needs || body.stops?.[0]?.items;
      const maxItems = kind === 'jastip' ? 20 : 30;
      const checked = cleanShoppingList(rawList, maxItems);
      if (checked.error) return sendError(res, checked.error, 400, 'SHOPPING_LIST_INVALID');
      const storeNameRaw = body.storeName || body.targetStore || body.namaToko ||
        body.stops?.[0]?.storeName || '';
      const storeName = filterPhoneFromNotes(sanitizeText(storeNameRaw, 120)).trim();
      if (kind === 'jastip' && (!storeName || storeName === '[disaring]')) {
        return sendError(res, 'Nama toko tujuan jastip wajib diisi.', 400, 'STORE_REQUIRED');
      }
      const estFromItems = checked.items.reduce((a, it) => a + it.qty * it.estPrice, 0);
      // Talangan driver: declared = batas harga belanjaan (priceCap),
      // wajib > 0 untuk jastip DAN belanja. Driver menalangi dulu;
      // struk di atas batas wajib persetujuan pelanggan sebelum antar.
      let declared = firstAmount(body, ['priceCap', 'batasHarga', 'maxBudget',
        'budgetLimit', 'maxShoppingAmount', 'shoppingBudget',
        'estimatedItemsTotal', 'jastipEstimatedItemsTotal', 'itemsEstimate',
        'estimasiHarga', 'estimatedTotal', 'estimateAmount', 'estimasiTotal']);
      if (declared === null && estFromItems > 0) declared = estFromItems;
      if (declared === null || declared <= 0 || declared > MAX_SHOPPING_AMOUNT) {
        return sendError(res,
          'Batas harga belanjaan wajib diisi dengan nominal wajar (maks Rp 5.000.000).',
          400, 'PRICE_CAP_INVALID');
      }
      tahap4 = {
        kind, items: checked.items, itemCount: checked.items.length,
        storeName: storeName === '[disaring]' ? '' : storeName,
        // declared = batas harga belanjaan (priceCap) deklarasi
        // pelanggan; ongkir tetap 100% hitungan server dan harga/total
        // dari HP diabaikan. Total awal ongkir+batas hanya info.
        itemsSubtotal: declared,
        fields: {
          serviceKind: kind,
          itemCount: checked.items.length,
          priceEstimated: true,
          isEstimate: true,
          priceCap: declared,
          shoppingBudgetMax: declared,
          budgetIsMax: true,
          estimatedItemsTotal: declared,
          driverAdvance: true,
          payOnDelivery: true,
          receiptStatus: 'none',
          receiptTotal: null,
          approvedReceiptTotal: null,
          receiptAnomaly: false,
          finalTotalAmount: null
        }
      };
    } else if (kind === 'paket') {
      let packageSize = normalizePackageSize(body.packageSize || body.size || body.ukuran || body.package_size);
      const weightKg = Number(body.weightKg ?? body.weight ?? body.beratKg);
      if (!Number.isFinite(weightKg) || weightKg <= 0 || weightKg > MAX_PACKAGE_WEIGHT_KG) {
        return sendError(res, 'Berat paket wajib diisi, maks 20 kg untuk armada motor.', 400, 'PACKAGE_WEIGHT_INVALID');
      }
      const hasDims = body.lengthCm || body.widthCm || body.heightCm;
      if (!packageSize && hasDims) {
        // Klien lama express hanya mengirim dimensi: turunkan ukuran darinya.
        const volKg = (Number(body.lengthCm || 20) * Number(body.widthCm || 15) * Number(body.heightCm || 10)) / 6000;
        const chargeable = Math.max(weightKg, volKg);
        packageSize = chargeable > 12 ? 'besar' : chargeable > 5 ? 'sedang' : 'kecil';
      }
      if (!packageSize) {
        return sendError(res, 'Ukuran paket wajib dipilih: kecil, sedang, atau besar.', 400, 'PACKAGE_SIZE_INVALID');
      }
      if (hasDims) {
        const dims = [Number(body.lengthCm || 20), Number(body.widthCm || 15), Number(body.heightCm || 10)]
          .sort((a, b) => b - a);
        if (dims[0] > 50 || dims[1] > 40 || dims[2] > 40) {
          return sendError(res, 'Paket melebihi kapasitas maksimal armada motor (Maks. 50×40×40 cm).', 400, 'PACKAGE_OVERLIMIT');
        }
      }
      const recipientName = sanitizeText(body.recipientName || body.namaPenerima, 80);
      if (!recipientName) {
        return sendError(res, 'Nama penerima paket wajib diisi.', 400, 'RECIPIENT_REQUIRED');
      }
      if (containsPhone(recipientName) || sanitizeText(body.recipientPhone, 25)) {
        return sendError(res, 'Nomor HP penerima tidak boleh dicantumkan. Komunikasi lewat chat aplikasi saja.', 400, 'RECIPIENT_PHONE_NOT_ALLOWED');
      }
      // Kode terima 6 digit dari CSPRNG. Verifikasi driver memakai hash
      // (salt per order); teks kode hanya disimpan agar serializer
      // pelanggan bisa menampilkannya ke pengirim — serializer driver
      // membuang kode, hash, dan salt (lihat driver/orders.js).
      const deliveryCode = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      const deliveryCodeSalt = crypto.randomBytes(8).toString('hex');
      tahap4 = {
        kind, items: [], itemCount: 0, storeName: '', itemsSubtotal: 0,
        packageSize, weightKg, recipientName, deliveryCode,
        fields: {
          serviceKind: kind,
          packageSize,
          weightKg,
          packageDescription: filterPhoneFromNotes(
            sanitizeText(body.packageDescription || body.isiPaket || body.packageType, 120)),
          deliveryCode,
          deliveryCodeHash: hashDeliveryCode(deliveryCodeSalt, deliveryCode),
          deliveryCodeSalt,
          deliveryCodeAttempts: 0,
          deliveryCodeLocked: false
        }
      };
    }

    let pickupAddr = sanitizeText(body.pickup?.address || body.pickupAddress || body.originAddress, 250);
    const dropoffAddr = sanitizeText(body.dropoff?.address || body.dropoffAddress || body.destinationAddress, 250);
    if (!pickupAddr && kind === 'jastip') pickupAddr = tahap4.storeName;
    if (!pickupAddr && kind === 'belanja') pickupAddr = tahap4.storeName || 'Toko terdekat (pilihan driver)';
    if (!pickupAddr || !dropoffAddr) {
      return sendError(res, 'Alamat jemput dan tujuan wajib diisi.', 400, 'ADDRESS_REQUIRED');
    }

    const isRide = ['reangbike', 'reangcar'].includes(rateCfg.normalizedType);
    let pLat, pLng, dLat, dLng;
    if (isRide || kind) {
      // Ride + tahap 4 wajib titik peta asli — tidak boleh diam-diam jatuh
      // ke koordinat default Indramayu. Jastip/belanja: pickup = titik toko,
      // dropoff = titik antar. Paket: jemput & tujuan wajib berbeda.
      const rawPLat = body.pickup?.lat ?? body.storeLat ?? body.pickupLat;
      const rawPLng = body.pickup?.lng ?? body.storeLng ?? body.pickupLng;
      const rawDLat = body.dropoff?.lat ?? body.dropoffLat;
      const rawDLng = body.dropoff?.lng ?? body.dropoffLng;
      if (!isValidCoord(rawPLat, rawPLng) || !isValidCoord(rawDLat, rawDLng)) {
        return sendError(res, kind === 'paket'
          ? 'Titik jemput dan tujuan paket wajib dipilih di peta (koordinat tidak valid).'
          : 'Titik toko dan titik antar wajib dipilih di peta (koordinat tidak valid).',
          400, 'COORD_REQUIRED');
      }
      pLat = Number(rawPLat); pLng = Number(rawPLng);
      dLat = Number(rawDLat); dLng = Number(rawDLng);
      if (kind === 'paket' && !(rawHaversineKm(pLat, pLng, dLat, dLng) > 0.05)) {
        return sendError(res, 'Titik jemput dan tujuan paket terlalu dekat. Pilih tujuan yang berbeda.', 400, 'SAME_LOCATION');
      }
      if (isRide && !(rawHaversineKm(pLat, pLng, dLat, dLng) > 0.05)) {
        return sendError(res, 'Titik jemput dan tujuan terlalu dekat. Pilih tujuan yang berbeda.', 400, 'SAME_LOCATION');
      }
    } else {
      pLat = Number(body.pickup?.lat || body.pickupLat || -6.3275);
      pLng = Number(body.pickup?.lng || body.pickupLng || 108.3249);
      dLat = Number(body.dropoff?.lat || body.dropoffLat || -6.3320);
      dLng = Number(body.dropoff?.lng || body.dropoffLng || 108.3295);
    }

    // Hitung ulang jarak & ongkos kirim 100% di server (Anti-Manipulasi Client).
    // Ride + tahap 4 lewat ride-fare (tarif settings/pricing per layanan,
    // paket termasuk faktor ukuran/berat) + snapshot komisi dari ongkir,
    // supaya perubahan settings nanti tidak mengubah pembagian order yang
    // sudah berjalan. Layanan lain: rumus lama persis.
    let serverDistanceKm;
    let deliveryFee;
    let rideCommissionSnapshot = null;
    let tahap4PackageSurcharge = 0;
    let routeSnapshot = null;
    {
      // Semua layanan: jarak tarif mengikuti jalan (keputusan Yuti),
      // dihitung server. Gagal rute -> pesanan tidak lanjut tarif salah.
      if (!isValidCoord(pLat, pLng) || !isValidCoord(dLat, dLng)) {
        return sendError(res, 'Titik lokasi wajib dipilih di peta (koordinat tidak valid).', 400, 'COORD_REQUIRED');
      }
      let q;
      try {
        q = await rideQuote(rateCfg.normalizedType, { lat: pLat, lng: pLng }, { lat: dLat, lng: dLng },
          kind === 'paket' ? { packageSize: tahap4.packageSize, weightKg: tahap4.weightKg } : undefined);
      } catch (err) {
        if (err && err.code === 'ROUTE_UNAVAILABLE') {
          return sendError(res, 'Rute jalan belum bisa dihitung. Coba lagi sebentar.', 503, 'ROUTE_UNAVAILABLE');
        }
        throw err;
      }
      serverDistanceKm = q.distanceKm;
      deliveryFee = q.fare;
      tahap4PackageSurcharge = q.packageSurcharge || 0;
      rideCommissionSnapshot = {
        appCommissionPercent: q.commissionPercent,
        appCommissionAmount: q.commissionAmount,
        driverNetEarning: q.driverNet
      };
      routeSnapshot = {
        routeDistanceKm: q.routeDistanceKm,
        routeDurationMin: q.routeDurationMin,
        routeSource: q.routeSource,
        routeGeometry: q.routeGeometry
      };
    }

    // Subtotal item makanan/belanja: harga TIDAK dipercaya dari HP.
    // Bila restoId menunjuk resto asli, menu + variasi + harga divalidasi
    // dari database. Katalog contoh lama (resto belum terdaftar) tetap jalan
    // dengan batas wajar dan ditandai priceValidated:false.
    let cleanFoodItems = [];
    let itemsSubtotal = 0;
    let priceValidated = false;
    let realRestoId = '';
    let realRestoName = '';
    const isFoodOrMart = ['reangfood', 'reangmart'].includes(rateCfg.normalizedType);
    const rawRestoId = sanitizeText(body.restoId || body.storeId, 80);
    if (isFoodOrMart && Array.isArray(body.items) && body.items.length && rawRestoId) {
      const restoSnap = await db.collection('resto_profiles').doc(rawRestoId).get();
      if (restoSnap.exists) {
        const checked = await validateMenuItems(db, rawRestoId, body.items);
        if (checked.error) {
          return sendError(res, checked.error, 400, checked.code || 'MENU_INVALID');
        }
        cleanFoodItems = checked.items;
        itemsSubtotal = checked.subtotal;
        priceValidated = true;
        realRestoId = rawRestoId;
        realRestoName = checked.restoName || '';
      }
    }
    if (tahap4) {
      cleanFoodItems = tahap4.items;
      itemsSubtotal = tahap4.itemsSubtotal;
    }
    if (!tahap4 && !priceValidated && Array.isArray(body.items)) {
      cleanFoodItems = body.items.slice(0, 30).map(it => {
        const qty = Math.max(1, Math.min(99, Number(it.qty || it.quantity || 1)));
        const price = Math.max(0, Math.min(2000000, Number(it.price || 0)));
        itemsSubtotal += qty * price;
        return {
          menuId: sanitizeText(it.menuId || it.id, 80),
          name: filterPhoneFromNotes(sanitizeText(it.name, 100)),
          qty,
          price
        };
      });
    }

    // Sanitasi stops untuk ReangJastip
    let cleanStops = [];
    if (Array.isArray(body.stops)) {
      cleanStops = body.stops.slice(0, 3).map((st, idx) => ({
        storeName: filterPhoneFromNotes(sanitizeText(st.storeName || `Toko ${idx + 1}`, 100)),
        address: sanitizeText(st.address || pickupAddr, 220),
        lat: Number(st.lat || pLat),
        lng: Number(st.lng || pLng),
        items: Array.isArray(st.items)
          ? st.items.slice(0, 20).map(it => ({
              name: filterPhoneFromNotes(sanitizeText(it.name, 100)),
              qty: Math.max(1, Math.min(99, Number(it.qty || 1))),
              estPrice: Math.max(0, Number(it.estPrice || 0))
            }))
          : [],
        status: idx === 0 ? 'in_progress' : 'pending',
        actualSpentAmount: 0,
        receiptVerified: false
      }));
    }

    
    // Validasi & hitung surcharge berat/dimensi khusus ReangExpress (armada motor)
    let packageSurcharge = 0;
    let packageMeta = null;
    if (rateCfg.normalizedType === "reangexpress" && !tahap4) {
      const actualKg = Math.max(0.1, Number(body.weightKg || 1));
      const lenCm = Math.max(1, Number(body.lengthCm || 20));
      const widCm = Math.max(1, Number(body.widthCm || 15));
      const heiCm = Math.max(1, Number(body.heightCm || 10));
      const dimsSorted = [lenCm, widCm, heiCm].sort((a, b) => b - a);

      if (actualKg > 20 || dimsSorted[0] > 50 || dimsSorted[1] > 40 || dimsSorted[2] > 40) {
        return sendError(res, "Paket melebihi kapasitas maksimal armada motor (Maks. 20 kg & 50×40×40 cm).", 400, "PACKAGE_OVERLIMIT");
      }

      const volKg = Number(((lenCm * widCm * heiCm) / 6000).toFixed(1));
      const chargeableKg = Math.max(actualKg, volKg);
      if (chargeableKg > 12) {
        packageSurcharge = 7000;
      } else if (chargeableKg > 5 || String(body.packageType || "").toLowerCase().includes("kardus")) {
        packageSurcharge = 3000;
      }
      packageMeta = { actualKg, volKg, chargeableKg, lenCm, widCm, heiCm, packageSurcharge };
    }

    if (kind === 'paket') {
      // Surcharge ukuran/berat sudah termasuk di deliveryFee (ride-fare);
      // packageSurcharge di sini 0 agar grossSubtotal tidak dobel.
      packageMeta = {
        packageSize: tahap4.packageSize,
        actualKg: tahap4.weightKg,
        weightKg: tahap4.weightKg,
        packageSurcharge: tahap4PackageSurcharge
      };
    }

    if (rateCfg.normalizedType === "reangmart") {
      const totalQty = cleanFoodItems.reduce((acc, it) => acc + it.qty, 0);
      if (totalQty > 25) {
        return sendError(res, "Maksimal 25 item per pesanan ReangMart agar muat aman di armada motor.", 400, "MART_MAX_ITEMS");
      }
    }

    const grossSubtotal = deliveryFee + itemsSubtotal + packageSurcharge;

    // Validasi Kupon Ketat di Server
    const rawCoupon = body.couponCode || body.promoCode || '';
    let discountAmount = 0;
    let appliedCouponCode = '';
    let appliedPromoRef = null;
    if (rawCoupon) {
      const couponCheck = await validateCouponServerSide(rawCoupon, grossSubtotal, rateCfg.normalizedType, body.restoId || body.storeId || '');
      if (couponCheck.error) {
        return sendError(res, couponCheck.error, 400, 'INVALID_COUPON');
      }
      discountAmount = couponCheck.discount;
      appliedCouponCode = couponCheck.code;
      if (couponCheck.promoCollection && couponCheck.promoId) {
        appliedPromoRef = db.collection(couponCheck.promoCollection).doc(couponCheck.promoId);
      }
    }

    const isTalangan = kind === 'jastip' || kind === 'belanja';
    // Kupon talangan hanya memotong ongkir, tidak memotong talangan
    // struk driver. Total awal = ongkir + batas (info, bukan tagihan).
    if (isTalangan) discountAmount = Math.min(discountAmount, deliveryFee);
    const finalPayable = isTalangan
      ? Math.max(0, grossSubtotal - discountAmount)
      : Math.max(3000, grossSubtotal - discountAmount);

    const rawPaymentMethod = String(body.paymentMethod || '').toLowerCase();
    const paymentMethod = ['qris', 'transfer'].includes(rawPaymentMethod)
      ? rawPaymentMethod : 'cash'; // 'tunai'/'cash' -> 'cash'
    // QRIS statis + kode unik: nominal bayar persis total+kode.
    // Talangan jastip/belanja: kode TIDAK diterbitkan di awal karena
    // total akhir belum pasti; kode terbit setelah struk disetujui
    // (driver/receipt atau customer/receipt-approve), bayar saat antar.
    let qrisFields = {};
    if (!isTalangan && (paymentMethod === 'qris' || paymentMethod === 'transfer')) {
      // Kode unik expert yang sama; transfer SeaBank nominal persis +
      // bukti wajib + dicek super admin (tidak otomatis).
      const alloc = await allocateQrisCode(db, finalPayable);
      qrisFields = paymentMethod === 'qris' ? alloc : {
        transferUniqueCode: alloc.qrisUniqueCode,
        transferPayAmount: alloc.qrisPayAmount,
        transferExpiresAt: alloc.qrisExpiresAt,
        transferBank: 'SeaBank'
      };
    }
    let paymentProofUrl = null;
    if (!isTalangan && paymentMethod === 'qris' && (body.paymentProofUrl || body.proofPhotoUrl)) {
      const imgCheck = validateSafeImageDataUrl(body.paymentProofUrl || body.proofPhotoUrl);
      if (!imgCheck.valid) {
        return sendError(res, imgCheck.error, 400, 'INVALID_PROOF_IMAGE');
      }
      paymentProofUrl = imgCheck.cleanDataUrl;
    }

    
    let resiNumber = null;
    if (rateCfg.normalizedType === "reangexpress") {
      const cleanResi = sanitizeText(body.resiNumber, 40).toUpperCase().replace(/[^A-Z0-9-]/g, "");
      const dStr = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      const rnd = Math.floor(1000 + Math.random() * 9000);
      resiNumber = cleanResi && cleanResi.startsWith("RJX-") ? cleanResi : `RJX-${dStr}-${rnd}`;
    }

    

  function buildOrderCodeNoDash(serviceType, fallbackSeed) {


    

    const svc = String(serviceType || "").toLowerCase();


    

    let prefix = "RO";


    

    if (svc === "reangride" || svc === "reangbike") prefix = "RR";


    

    else if (svc === "reangfood") prefix = "RF";


    

    else if (svc === "reangcar") prefix = "RC";


    

    else if (svc === "reangjastip") prefix = "RJ";


    

    else if (svc === "reangexpress") prefix = "RE";


    

    else if (svc === "reangbelanja" || svc === "reangmart") prefix = "RB";


    

    const existing = String(fallbackSeed || "").replace(/-/g, "").trim().toUpperCase();


    

    if (/^(RR|RF|RC|RJ|RE|RB|RO)\d{5}$/.test(existing)) {


    

      return existing;


    

    }


    

    const digits = existing.replace(/\D/g, "");


    

    if (digits.length >= 5) {


    

      return prefix + digits.slice(-5);


    

    }


    

    const num = Math.floor(10000 + Math.random() * 90000);


    

    return prefix + String(num);


    

  }


    

  let orderCode = buildOrderCodeNoDash(rateCfg.normalizedType);
  
function buildShortCode2L5D(serviceType, fallbackSeed) {
  const svc = String(serviceType || '').toLowerCase();
  let prefix = 'RO';
  if (svc === 'reangride' || svc === 'reangbike') prefix = 'RR';
  else if (svc === 'reangfood') prefix = 'RF';
  else if (svc === 'reangcar') prefix = 'RC';
  else if (svc === 'reangjastip') prefix = 'RJ';
  else if (svc === 'reangexpress') prefix = 'RE';
  else if (svc === 'reangbelanja' || svc === 'reangmart') prefix = 'RB';

  const existing = String(fallbackSeed || '').replace(/-/g, '').trim().toUpperCase();
  if (/^(RR|RF|RC|RJ|RE|RB|RO)\d{5}$/.test(existing)) {
    return existing;
  }
  const digits = existing.replace(/\D/g, '');
  if (digits.length >= 5) {
    return prefix + digits.slice(-5);
  }
  const num = Math.floor(10000 + Math.random() * 90000);
  return prefix + String(num);
}

  orderCode = buildOrderCodeNoDash(rateCfg.normalizedType, resiNumber || String(Date.now()));
  const orderDoc = {
    orderCode,
    orderCode,
      resiNumber,
      customerId: uid,
      customerName: sanitizeText(body.customerName || user.name || 'Warga Indramayu', 80),
      customerPhone: sanitizeText(body.customerPhone || user.phone || '', 25),
      serviceType: rateCfg.normalizedType,
      serviceName: rateCfg.name,
      pickup: { address: pickupAddr, lat: pLat, lng: pLng },
      dropoff: { address: dropoffAddr, lat: dLat, lng: dLng },
      distanceKm: serverDistanceKm,
      ...(routeSnapshot || {}),
      deliveryFee,
      ...(rideCommissionSnapshot || {}),
      itemsSubtotal,
      discountAmount,
      couponCode: appliedCouponCode,
      totalAmount: finalPayable,
      finalGrandTotal: finalPayable,
      notes: filterPhoneFromNotes(sanitizeText(body.notes, 300)),
      recipientName: kind === 'paket' ? tahap4.recipientName : sanitizeText(body.recipientName, 80),
      recipientPhone: kind === 'paket' ? '' : sanitizeText(body.recipientPhone, 25),
      ...(tahap4 ? tahap4.fields : {}),
      packageType: filterPhoneFromNotes(sanitizeText(body.packageType, 80)),
      packageMeta,
      items: cleanFoodItems,
      restoId: realRestoId,
      storeId: sanitizeText(body.restoId || body.storeId, 80),
      storeName: realRestoName || (tahap4 && tahap4.storeName) || sanitizeText(body.restoName || body.storeName, 120),
      substitutionRule: filterPhoneFromNotes(sanitizeText(body.substitutionRule, 80)),
      stops: cleanStops,
      paymentMethod,
      paymentStatus: isTalangan ? 'pay_on_delivery'
        : paymentMethod === 'qris' ? 'awaiting_qris_verification'
        : paymentMethod === 'transfer' ? 'awaiting_transfer_proof' : 'cash_on_delivery',
      ...(isTalangan ? { estimatedTotalAmount: finalPayable } : {}),
      ...qrisFields,
      priceValidated,
      paymentProofUrl,
      status: realRestoId ? 'waiting_resto' : 'searching_driver',
      orderStatus: realRestoId ? 'WAITING_RESTO' : 'SEARCHING_DRIVER',
      driverUid: null,
      jastipEstimatedItemsTotal: kind === 'jastip' ? tahap4.itemsSubtotal : 0,
      receiptConfirmedAllStops: true, qrisRequiresAdminValidation: false,
      driverId: null,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    };

    const ref = await db.collection('orders').add(orderDoc);
    if (appliedPromoRef) {
      // Catat pemakaian promo setelah order benar-benar dibuat.
      // Best-effort: kegagalan increment tidak menggagalkan order pelanggan.
      try {
        await appliedPromoRef.update({
          usedCount: FieldValue.increment(1),
          lastUsedAt: FieldValue.serverTimestamp()
        });
      } catch (_) {}
    }
    await logActivity(authCtx, 'order_created',
      `Membuat order ${orderCode} (${rateCfg.name || rateCfg.normalizedType}) senilai ${rupiah(finalPayable)}.`,
      { targetType: 'order', targetId: ref.id, metadata: { orderCode, serviceType: rateCfg.normalizedType, amount: finalPayable, paymentMethod } });
    const { deliveryCodeHash, deliveryCodeSalt, ...publicOrderDoc } = orderDoc;
    return sendSuccess(res, {
      orderId: ref.id,
      orderCode,
      resiNumber,
      id: ref.id,
      ...(kind === 'paket' ? { deliveryCode: tahap4.deliveryCode } : {}),
      order: { id: ref.id, ...publicOrderDoc }
    }, 201);
  } catch (err) {
    console.error('order-create:', err && err.message);
    return sendError(res, 'Gagal membuat pesanan. Coba lagi sebentar.', 500, 'ORDER_CREATE_ERROR');
  }
};
