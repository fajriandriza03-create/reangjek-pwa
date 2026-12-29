const { sendSuccess, sendError, methodNotAllowed } = require('../_lib/responseHelper');
const {
  db, requireOps, fail, parseLimit, sanitizeText, scrubText, cleanName,
  maskPhone, maskPlate, tsToIso, isMangkalActive, sortByNewest,
  ACTIVE_ORDER_STATUSES
} = require('./_shared');

/**
 * GET /api/ops/partners?type=driver|resto|lapak|applications&q=&limit=50
 * Daftar mitra Admin Operasional, baca-saja dan tersamar.
 * Tanpa saldo, rekening, nomor HP/SIM utuh, alamat rumah lapak, dan
 * koordinat persis driver. Persetujuan mitra tetap khusus Super Admin.
 */

function matchQ(q, values) {
  if (!q) return true;
  return values.some((v) => String(v || '').toLowerCase().includes(q));
}

async function listDrivers(q, limit) {
  const [userSnap, profileSnap, activeSnap] = await Promise.all([
    db.collection('users').where('role', '==', 'driver').limit(200).get(),
    db.collection('driver_profiles').limit(200).get(),
    db.collection('orders').where('status', 'in', ACTIVE_ORDER_STATUSES).limit(200).get()
  ]);
  const profiles = new Map();
  profileSnap.docs.forEach((doc) => profiles.set(doc.id, doc.data() || {}));
  const busyIds = new Set();
  activeSnap.docs.forEach((doc) => {
    const d = doc.data() || {};
    const driverId = d.driverId || d.driverUid;
    if (driverId) busyIds.add(driverId);
  });

  const seen = new Set();
  const drivers = [];
  userSnap.docs.forEach((doc) => {
    const u = doc.data() || {};
    const p = profiles.get(doc.id) || {};
    seen.add(doc.id);
    drivers.push({
      id: doc.id,
      type: 'driver',
      name: cleanName(u.name || p.name),
      phoneMasked: maskPhone(u.phone || p.phone || ''),
      vehicleType: sanitizeText(p.vehicleType || u.vehicleType || '', 30),
      vehicleModel: scrubText(p.vehicleModel || u.vehicleBrand || '', 60),
      plateMasked: maskPlate(p.plateNumber || u.plateNumber),
      rating: Number.isFinite(Number(p.rating != null ? p.rating : u.rating))
        ? Number(p.rating != null ? p.rating : u.rating) : null,
      totalTrips: Number(p.totalTrips || 0),
      isOnline: Boolean(u.isOnline || p.isOnline),
      busy: busyIds.has(doc.id),
      status: sanitizeText(u.status || 'active', 30),
      verificationStatus: sanitizeText(u.verificationStatus || p.verificationStatus || 'verified', 30),
      createdAt: tsToIso(u.createdAt)
    });
  });
  // Profil driver lama tanpa dokumen users role driver tetap ditampilkan.
  profiles.forEach((p, id) => {
    if (seen.has(id)) return;
    drivers.push({
      id,
      type: 'driver',
      name: cleanName(p.name),
      phoneMasked: maskPhone(p.phone || ''),
      vehicleType: sanitizeText(p.vehicleType || '', 30),
      vehicleModel: scrubText(p.vehicleModel || '', 60),
      plateMasked: maskPlate(p.plateNumber),
      rating: Number.isFinite(Number(p.rating)) ? Number(p.rating) : null,
      totalTrips: Number(p.totalTrips || 0),
      isOnline: Boolean(p.isOnline),
      busy: busyIds.has(id),
      status: 'active',
      verificationStatus: sanitizeText(p.verificationStatus || 'verified', 30),
      createdAt: tsToIso(p.createdAt)
    });
  });

  return sortByNewest(drivers.filter((d) => matchQ(q, [d.name, d.vehicleModel])))
    .slice(0, limit);
}

async function listStores(type, q, limit) {
  const snap = await db.collection('resto_profiles').limit(300).get();
  const nowMs = Date.now();
  const stores = [];
  snap.docs.forEach((doc) => {
    const d = doc.data() || {};
    const isLapak = d.storeType === 'lapak_umkm';
    if (type === 'lapak' ? !isLapak : isLapak) return;
    if (isLapak) {
      const mangkal = isMangkalActive(d, nowMs);
      const m = d.mangkalActive && typeof d.mangkalActive === 'object' ? d.mangkalActive : null;
      stores.push({
        id: doc.id,
        type: 'lapak',
        name: cleanName(d.name, 120),
        category: scrubText(d.category || '', 60),
        lapakType: d.lapakType === 'rumahan' ? 'rumahan' : 'keliling',
        // Wilayah saja; alamat rumah persis lapak tidak dikeluarkan.
        region: scrubText(d.region || d.district || '', 80),
        status: sanitizeText(d.status || 'pending', 30),
        verificationStatus: sanitizeText(d.verificationStatus || d.status || 'pending', 30),
        registeredVia: sanitizeText(d.registeredVia || 'self', 30),
        isMangkal: mangkal,
        mangkalPlaceName: mangkal && m ? scrubText(m.placeName || '', 120) : '',
        mangkalExpiresAt: mangkal && m ? tsToIso(m.expiresAt) : null,
        deliveryRadiusKm: Number.isFinite(Number(d.deliveryRadiusKm))
          ? Number(d.deliveryRadiusKm) : null,
        rating: Number.isFinite(Number(d.rating)) ? Number(d.rating) : null,
        createdAt: tsToIso(d.createdAt)
      });
    } else {
      stores.push({
        id: doc.id,
        type: 'resto',
        name: cleanName(d.name, 120),
        category: scrubText(d.category || '', 60),
        // Alamat usaha resto memang tampil di katalog publik pelanggan.
        address: scrubText(d.address || '', 180),
        region: scrubText(d.region || d.district || '', 80),
        isOpen: d.isOpen !== false,
        busyMode: Boolean(d.busyMode),
        openHours: scrubText(d.openHours || '', 60),
        rating: Number.isFinite(Number(d.rating)) ? Number(d.rating) : null,
        status: sanitizeText(d.status || 'active', 30),
        verificationStatus: sanitizeText(d.verificationStatus || 'verified', 30),
        createdAt: tsToIso(d.createdAt)
      });
    }
  });
  return sortByNewest(stores.filter((s) => matchQ(q, [s.name, s.category, s.region, s.address, s.mangkalPlaceName])))
    .slice(0, limit);
}

async function listApplications(q, limit) {
  const snap = await db.collection('partner_applications').limit(200).get();
  const applications = snap.docs.map((doc) => {
    const d = doc.data() || {};
    return {
      id: doc.id,
      type: 'application',
      applicantName: cleanName(d.applicantName),
      phoneMasked: maskPhone(d.phone || ''),
      partnerType: ['resto', 'lapak_umkm'].includes(d.partnerType) ? d.partnerType : 'driver',
      status: sanitizeText(d.status || 'PENDING', 30),
      vehicleType: sanitizeText(d.vehicleType || '', 30),
      vehicleModel: scrubText(d.vehicleModel || '', 60),
      plateMasked: maskPlate(d.plateNumber),
      // Nomor SIM tidak dikirim, cukup tanda ada/tidak.
      hasSimNumber: Boolean(d.simNumber),
      storeName: cleanName(d.storeName, 120),
      storeCategory: scrubText(d.storeCategory || '', 60),
      storeAddress: scrubText(d.storeAddress || '', 180),
      reviewReason: scrubText(d.reviewReason || '', 200),
      createdAt: tsToIso(d.createdAt),
      reviewedAt: tsToIso(d.reviewedAt)
    };
  });
  const filtered = applications.filter((a) =>
    matchQ(q, [a.applicantName, a.storeName, a.storeAddress]));
  // Antrean menunggu paling atas, lalu terbaru.
  filtered.sort((a, b) => {
    const aw = a.status === 'PENDING' ? 0 : 1;
    const bw = b.status === 'PENDING' ? 0 : 1;
    if (aw !== bw) return aw - bw;
    return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  });
  return filtered.slice(0, limit);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const authCtx = await requireOps(req, res);
  if (!authCtx) return;

  try {
    const query = req.query || {};
    const type = sanitizeText(query.type || 'driver', 30).toLowerCase();
    const q = sanitizeText(query.q || '', 80).toLowerCase();
    const limit = parseLimit(query.limit, 50, 100);

    let partners;
    if (type === 'driver') partners = await listDrivers(q, limit);
    else if (type === 'resto' || type === 'lapak') partners = await listStores(type, q, limit);
    else if (type === 'applications') partners = await listApplications(q, limit);
    else return sendError(res, 'Jenis mitra tidak dikenali.', 400, 'INVALID_TYPE');

    return sendSuccess(res, {
      type,
      partners,
      count: partners.length,
      generatedAt: new Date().toISOString()
    });
  } catch (err) {
    return fail(res, err, '[OPS_PARTNERS_ERROR]');
  }
};
