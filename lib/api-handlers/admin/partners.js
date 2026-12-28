const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { requireSuperAdmin, writeAdminLog, tsToIso, fail } = require('./_shared');

/**
 * Verifikasi mitra (Super Admin v2 Tahap A).
 *
 * GET  /api/admin/partners
 *   Antrean pengajuan mitra dari koleksi partner_applications (ditulis oleh
 *   customer/support-sos action APPLY_PARTNER, status awal 'PENDING'),
 *   plus riwayat keputusan terakhir.
 *
 * POST /api/admin/partners
 *   { action: 'approve_application' | 'reject_application', appId, reason? }
 *   { action: 'approve_lapak' | 'reject_lapak', lapakId, reason? }
 *   { action: 'verify_user' | 'unverify_user', uid }
 *
 * Lapak UMKM: pengajuan daftar sendiri/admin TIDAK masuk
 * partner_applications, melainkan profil resto_profiles
 * storeType:'lapak_umkm' status pending (lihat lapak/profile).
 * GET karena itu juga mengembalikan `lapak` (semua lapak asli) dan
 * `lapakPending`. Pengajuan partner_applications berjenis lapak
 * (partnerType 'lapak_umkm'/'lapak') dibaca sebagai lapak, BUKAN driver.
 *
 * Keputusan desain status verifikasi (aditif, tidak mengunci akun lama):
 * - Field users.verificationStatus: 'verified' | 'pending' | 'rejected'.
 * - Akun lama yang TIDAK punya field ini dianggap terverifikasi (grandfathered),
 *   sama seperti default yang sudah dipakai driver/orders
 *   (user.verificationStatus || 'verified'). Jadi tidak ada akun existing
 *   yang tiba-tiba terkunci saat fitur ini naik.
 * - Penegakan hanya berlaku untuk status eksplisit 'pending'/'rejected'
 *   (lihat guard di driver/orders, resto/orders, auth/session).
 * - Setujui pengajuan = role pengguna diubah jadi driver/resto,
 *   verificationStatus 'verified', dan profil mitra (driver_profiles /
 *   resto_profiles) dibuat/diperbarui dari data pengajuan, dalam satu transaksi.
 * - Tolak pengajuan TIDAK mengubah role dan tidak mengunci akun yang sudah
 *   berjalan; hanya status pengajuan yang jadi 'REJECTED' + alasan.
 */

function partnerTypeOf(raw) {
  if (raw === 'resto') return 'resto';
  if (raw === 'lapak_umkm' || raw === 'lapak') return 'lapak_umkm';
  return 'driver';
}

function mapLapak(doc, owner) {
  const d = doc.data() || {};
  const m = d.mangkalActive && typeof d.mangkalActive === 'object' ? d.mangkalActive : null;
  const expiresMs = m && m.expiresAt
    ? (typeof m.expiresAt.toDate === 'function' ? m.expiresAt.toDate().getTime()
      : (typeof m.expiresAt === 'number' ? m.expiresAt : Date.parse(m.expiresAt)))
    : null;
  const mangkalAktif = Boolean(m && !m.closedManually && expiresMs && expiresMs > Date.now());
  return {
    id: doc.id,
    lapakId: doc.id,
    ownerUid: d.ownerUid || '',
    ownerName: (owner && owner.name) || '',
    ownerEmail: (owner && owner.email) || '',
    phone: (owner && owner.phone) || d.phone || '',
    name: d.name || 'Lapak UMKM',
    category: d.category || '',
    lapakType: d.lapakType === 'rumahan' ? 'rumahan' : 'keliling',
    region: d.region || d.district || '',
    // Alamat persis hanya ke super admin (endpoint ini khusus pemilik)
    // untuk keperluan verifikasi; katalog publik tidak pernah memuatnya.
    address: d.address || '',
    status: d.status || 'pending',
    verificationStatus: d.verificationStatus || d.status || 'pending',
    commissionPercent: Number.isFinite(Number(d.commissionPercent)) ? Number(d.commissionPercent) : 8,
    deliveryRadiusKm: Number(d.deliveryRadiusKm || 5),
    registeredVia: d.registeredVia || 'self',
    reviewReason: d.reviewReason || '',
    isMangkalActive: mangkalAktif,
    mangkalPlace: mangkalAktif ? (m.placeName || '') : '',
    mangkalExpiresAt: mangkalAktif ? new Date(expiresMs).toISOString() : null,
    rating: Number.isFinite(Number(d.rating)) ? Number(d.rating) : null,
    createdAt: tsToIso(d.createdAt),
    updatedAt: tsToIso(d.updatedAt)
  };
}

async function listLapak() {
  const snap = await db.collection('resto_profiles')
    .where('storeType', '==', 'lapak_umkm').limit(100).get();
  const ownerUids = [...new Set(snap.docs.map((d) => (d.data() || {}).ownerUid).filter(Boolean))];
  const owners = {};
  if (ownerUids.length && typeof db.getAll === 'function') {
    const refs = ownerUids.map((uid) => db.collection('users').doc(uid));
    const userSnaps = await db.getAll(...refs);
    userSnaps.forEach((u) => { if (u.exists) owners[u.id] = u.data() || {}; });
  }
  return snap.docs.map((doc) => mapLapak(doc, owners[(doc.data() || {}).ownerUid]))
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

function mapApplication(doc) {
  const d = doc.data() || {};
  return {
    id: doc.id,
    uid: d.uid || '',
    applicantName: d.applicantName || '',
    phone: d.phone || '',
    partnerType: partnerTypeOf(d.partnerType),
    status: d.status || 'PENDING',
    vehicleType: d.vehicleType || '',
    plateNumber: d.plateNumber || '',
    vehicleModel: d.vehicleModel || '',
    // Nomor SIM tidak dikirim utuh ke panel; cukup tanda ada/tidak.
    hasSimNumber: Boolean(d.simNumber),
    storeName: d.storeName || '',
    storeCategory: d.storeCategory || '',
    storeAddress: d.storeAddress || '',
    reviewReason: d.reviewReason || '',
    createdAt: tsToIso(d.createdAt),
    reviewedAt: tsToIso(d.reviewedAt)
  };
}

async function approveApplication(authCtx, appId) {
  const appRef = db.collection('partner_applications').doc(appId);
  let result = null;

  await db.runTransaction(async (tx) => {
    const appSnap = await tx.get(appRef);
    if (!appSnap.exists) {
      const err = new Error('NOT_FOUND'); err.code = 'NOT_FOUND'; throw err;
    }
    const app = appSnap.data() || {};
    if ((app.status || 'PENDING') !== 'PENDING') {
      const err = new Error('ALREADY_REVIEWED'); err.code = 'ALREADY_REVIEWED'; throw err;
    }
    const uid = String(app.uid || '');
    if (!uid) {
      const err = new Error('INVALID_APPLICATION'); err.code = 'INVALID_APPLICATION'; throw err;
    }
    const partnerType = partnerTypeOf(app.partnerType);
    const userRef = db.collection('users').doc(uid);
    const userSnap = await tx.get(userRef);
    if (!userSnap.exists) {
      const err = new Error('USER_NOT_FOUND'); err.code = 'USER_NOT_FOUND'; throw err;
    }

    let profileRef = null;
    let profileData = null;
    if (partnerType === 'lapak_umkm') {
      const lapakQuery = db.collection('resto_profiles').where('ownerUid', '==', uid).limit(1);
      const lapakSnap = await tx.get(lapakQuery);
      if (!lapakSnap.empty && (lapakSnap.docs[0].data() || {}).storeType === 'lapak_umkm') {
        profileRef = lapakSnap.docs[0].ref;
        profileData = {
          status: 'active', verificationStatus: 'verified',
          commissionPercent: Number.isFinite(Number((lapakSnap.docs[0].data() || {}).commissionPercent))
            ? Number((lapakSnap.docs[0].data() || {}).commissionPercent) : 8,
          updatedAt: FieldValue.serverTimestamp()
        };
      } else if (!lapakSnap.empty) {
        const err = new Error('INVALID_APPLICATION'); err.code = 'INVALID_APPLICATION'; throw err;
      } else {
        profileRef = db.collection('resto_profiles').doc();
        profileData = {
          restoId: profileRef.id, ownerUid: uid,
          name: sanitizeText(app.storeName || '', 80) || 'Lapak UMKM',
          category: sanitizeText(app.storeCategory || '', 50),
          address: sanitizeText(app.storeAddress || '', 180),
          region: sanitizeText(app.region || app.district || '', 80),
          storeType: 'lapak_umkm',
          lapakType: app.lapakType === 'rumahan' ? 'rumahan' : 'keliling',
          commissionPercent: 8, deliveryRadiusKm: 5,
          status: 'active', verificationStatus: 'verified',
          isOpen: false, balance: 0, rating: null,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        };
      }
    } else if (partnerType === 'driver') {
      profileRef = db.collection('driver_profiles').doc(uid);
      const profSnap = await tx.get(profileRef);
      const existing = profSnap.exists ? (profSnap.data() || {}) : null;
      profileData = {
        uid,
        vehicleType: app.vehicleType === 'CAR' ? 'CAR' : 'MOTOR',
        plateNumber: sanitizeText(app.plateNumber || '', 20).toUpperCase(),
        vehicleModel: sanitizeText(app.vehicleModel || '', 60),
        verificationStatus: 'verified',
        updatedAt: FieldValue.serverTimestamp()
      };
      if (!existing) {
        // Profil baru: nilai awal sama seperti default driver/status-location.
        Object.assign(profileData, {
          isOnline: false,
          lat: -6.3264,
          lng: 108.3200,
          serviceFilters: ['REANG_BIKE', 'REANG_FOOD', 'REANG_MART', 'REANG_JASTIP', 'REANG_EXPRESS'],
          maxCashModal: 100000,
          turboAccept: false,
          myDestination: null,
          creditBalance: 25000,
          cashBalance: 0,
          rating: 5.0,
          totalTrips: 0,
          createdAt: FieldValue.serverTimestamp()
        });
      }
      // Profil lama: saldo/status online tidak disentuh.
    } else if (partnerType === 'lapak_umkm') {
      // Lapak satu koleksi dengan resto (storeType lapak_umkm, komisi 8%).
      // Profil yang sudah dibuat REGISTER_LAPAK tinggal diverifikasi;
      // pengajuan tanpa profil dibuatkan profil lapak terverifikasi.
      const lapakQuery = db.collection('resto_profiles').where('ownerUid', '==', uid).limit(1);
      const lapakSnap = await tx.get(lapakQuery);
      if (!lapakSnap.empty) {
        profileRef = lapakSnap.docs[0].ref;
        const existingLapak = lapakSnap.docs[0].data() || {};
        profileData = {
          name: sanitizeText(app.storeName || '', 80) || existingLapak.name || '',
          category: sanitizeText(app.storeCategory || '', 50) || existingLapak.category || 'Lapak UMKM',
          storeType: 'lapak_umkm',
          commissionPercent: Number.isFinite(Number(existingLapak.commissionPercent))
            ? Number(existingLapak.commissionPercent) : 8,
          status: 'active',
          verificationStatus: 'verified',
          updatedAt: FieldValue.serverTimestamp()
        };
      } else {
        profileRef = db.collection('resto_profiles').doc();
        profileData = {
          restoId: profileRef.id,
          ownerUid: uid,
          name: sanitizeText(app.storeName || '', 80) || 'Lapak UMKM Indramayu',
          category: sanitizeText(app.storeCategory || 'Lapak UMKM', 50),
          address: sanitizeText(app.storeAddress || '', 180),
          region: sanitizeText(app.storeAddress || '', 80),
          district: sanitizeText(app.storeAddress || '', 80),
          lat: Number.isFinite(Number(app.lat)) ? Number(app.lat) : null,
          lng: Number.isFinite(Number(app.lng)) ? Number(app.lng) : null,
          storeType: 'lapak_umkm',
          lapakType: 'keliling',
          commissionPercent: 8,
          deliveryRadiusKm: 5,
          deliveryRadiusMaxKm: 5,
          isOpen: false,
          busyMode: false,
          openHours: '',
          promoText: '',
          balance: 0,
          rating: null,
          ratingCount: 0,
          menuCategories: [],
          menuVariations: [],
          mangkalSchedule: {},
          mangkalActive: null,
          status: 'active',
          verificationStatus: 'verified',
          registeredVia: 'admin',
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        };
      }
    } else {
      const restoQuery = db.collection('resto_profiles').where('ownerUid', '==', uid).limit(1);
      const restoSnap = await tx.get(restoQuery);
      if (!restoSnap.empty) {
        profileRef = restoSnap.docs[0].ref;
        profileData = {
          name: sanitizeText(app.storeName || '', 80) || (restoSnap.docs[0].data() || {}).name || '',
          category: sanitizeText(app.storeCategory || '', 50),
          address: sanitizeText(app.storeAddress || '', 180),
          verificationStatus: 'verified',
          updatedAt: FieldValue.serverTimestamp()
        };
        if (Number.isFinite(Number(app.lat))) profileData.lat = Number(app.lat);
        if (Number.isFinite(Number(app.lng))) profileData.lng = Number(app.lng);
      } else {
        profileRef = db.collection('resto_profiles').doc();
        profileData = {
          restoId: profileRef.id,
          ownerUid: uid,
          name: sanitizeText(app.storeName || '', 80) || 'Mitra Kuliner Indramayu',
          category: sanitizeText(app.storeCategory || 'Kuliner Indramayu', 50),
          address: sanitizeText(app.storeAddress || '', 180),
          lat: Number.isFinite(Number(app.lat)) ? Number(app.lat) : -6.3264,
          lng: Number.isFinite(Number(app.lng)) ? Number(app.lng) : 108.3200,
          isOpen: true,
          busyMode: false,
          openHours: '08:00 - 21:00',
          promoText: '',
          balance: 0,
          rating: 5.0,
          verificationStatus: 'verified',
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        };
      }
    }

    tx.update(appRef, {
      status: 'APPROVED',
      reviewedBy: authCtx.uid,
      reviewedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    const existingRole = (userSnap.data() || {}).role;
    tx.update(userRef, {
      role: ['super_admin', 'admin_ops'].includes(existingRole) ? existingRole : partnerType,
      verificationStatus: 'verified',
      verifiedAt: FieldValue.serverTimestamp(),
      verifiedBy: authCtx.uid,
      phone: sanitizeText(app.phone || '', 15) || (userSnap.data() || {}).phone || '',
      updatedAt: FieldValue.serverTimestamp()
    });
    tx.set(profileRef, profileData, { merge: true });

    result = {
      appId,
      uid,
      partnerType,
      applicantName: app.applicantName || '',
      status: 'APPROVED'
    };
  });

  return result;
}

async function rejectApplication(authCtx, appId, reason) {
  const appRef = db.collection('partner_applications').doc(appId);
  let result = null;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(appRef);
    if (!snap.exists) {
      const err = new Error('NOT_FOUND'); err.code = 'NOT_FOUND'; throw err;
    }
    const app = snap.data() || {};
    if ((app.status || 'PENDING') !== 'PENDING') {
      const err = new Error('ALREADY_REVIEWED'); err.code = 'ALREADY_REVIEWED'; throw err;
    }
    tx.update(appRef, {
      status: 'REJECTED',
      reviewReason: reason,
      reviewedBy: authCtx.uid,
      reviewedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    result = {
      appId,
      uid: app.uid || '',
      partnerType: partnerTypeOf(app.partnerType),
      applicantName: app.applicantName || '',
      status: 'REJECTED'
    };
  });
  return result;
}

async function decideLapak(authCtx, lapakId, approve, reason) {
  const lapakRef = db.collection('resto_profiles').doc(lapakId);
  let result = null;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(lapakRef);
    if (!snap.exists || (snap.data() || {}).storeType !== 'lapak_umkm') {
      const err = new Error('NOT_FOUND'); err.code = 'NOT_FOUND'; throw err;
    }
    const lapak = snap.data() || {};
    const ownerUid = String(lapak.ownerUid || '');
    let userRef = null; let userSnap = null;
    if (ownerUid) {
      userRef = db.collection('users').doc(ownerUid);
      userSnap = await tx.get(userRef);
    }
    tx.update(lapakRef, approve ? {
      status: 'active', verificationStatus: 'verified', reviewReason: '',
      commissionPercent: Number.isFinite(Number(lapak.commissionPercent)) ? Number(lapak.commissionPercent) : 8,
      reviewedBy: authCtx.uid, reviewedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    } : {
      status: 'rejected', verificationStatus: 'rejected', reviewReason: reason,
      reviewedBy: authCtx.uid, reviewedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    if (userRef && userSnap && userSnap.exists) {
      const role = (userSnap.data() || {}).role;
      if (approve) {
        tx.update(userRef, {
          // Pemilik/admin tidak diturunkan perannya; pendaftar biasa
          // menjadi lapak_umkm terverifikasi.
          role: ['super_admin', 'admin_ops', 'driver', 'resto'].includes(role) ? role : 'lapak_umkm',
          verificationStatus: 'verified',
          verifiedAt: FieldValue.serverTimestamp(), verifiedBy: authCtx.uid,
          updatedAt: FieldValue.serverTimestamp()
        });
      } else if (role === 'lapak_umkm') {
        tx.update(userRef, {
          verificationStatus: 'rejected',
          updatedAt: FieldValue.serverTimestamp()
        });
      }
    }
    result = { lapakId, ownerUid, name: lapak.name || '', status: approve ? 'APPROVED' : 'REJECTED' };
  });
  return result;
}

module.exports = async function handler(req, res) {
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    if (req.method === 'GET') {
      const [pendingSnap, decidedSnap] = await Promise.all([
        db.collection('partner_applications').where('status', '==', 'PENDING').limit(50).get(),
        db.collection('partner_applications').where('status', 'in', ['APPROVED', 'REJECTED']).limit(30).get()
      ]);
      const pending = pendingSnap.docs.map(mapApplication)
        .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
      const decided = decidedSnap.docs.map(mapApplication)
        .sort((a, b) => String(b.reviewedAt || b.createdAt || '').localeCompare(String(a.reviewedAt || a.createdAt || '')));
      // Antrean Lapak UMKM: pendaftaran REGISTER_LAPAK / ADMIN_CREATE_LAPAK
      // menulis users.role='lapak_umkm' + verificationStatus='pending' dan
      // profil resto_profiles storeType='lapak_umkm', bukan partner_applications.
      // Tanpa ini lapak pending tidak pernah tampil untuk diverifikasi.
      const [lapakUsersSnap, lapakProfilesSnap] = await Promise.all([
        db.collection('users').where('role', '==', 'lapak_umkm').limit(100).get(),
        db.collection('resto_profiles').where('storeType', '==', 'lapak_umkm').limit(100).get()
      ]);
      const lapakProfileByOwner = {};
      lapakProfilesSnap.docs.forEach((d) => {
        const pd = d.data() || {};
        if (pd.ownerUid) lapakProfileByOwner[pd.ownerUid] = { id: d.id, ...pd };
      });
      const lapakPending = lapakUsersSnap.docs
        .map((d) => ({ uid: d.id, ...(d.data() || {}) }))
        .filter((u) => u.verificationStatus === 'pending')
        .map((u) => {
          const prof = lapakProfileByOwner[u.uid] || {};
          return {
            uid: u.uid,
            applicantName: u.name || '',
            email: u.email || '',
            phone: u.phone || '',
            partnerType: 'lapak_umkm',
            status: 'PENDING',
            verificationStatus: 'pending',
            lapakId: prof.id || '',
            storeName: prof.name || '',
            storeCategory: prof.category || '',
            // Wilayah saja; alamat rumah persis lapak tidak dikeluarkan ke antrean.
            region: prof.region || prof.district || '',
            lapakType: prof.lapakType === 'rumahan' ? 'rumahan' : 'keliling',
            registeredVia: prof.registeredVia || 'self',
            createdAt: tsToIso(prof.createdAt || u.createdAt)
          };
        })
        .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
      const lapak = lapakProfilesSnap.docs.map((d) => mapLapak(d, null));
      return sendSuccess(res, { pending, decided, lapak, lapakPending });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      const action = sanitizeText(body.action || '', 40);

      if (action === 'approve_application' || action === 'reject_application') {
        const appId = sanitizeText(body.appId || '', 80);
        if (!appId) return sendError(res, 'ID pengajuan wajib diisi.', 400, 'BAD_REQUEST');
        const reason = sanitizeText(body.reason || '', 300);
        if (action === 'reject_application' && !reason) {
          return sendError(res, 'Alasan penolakan wajib diisi agar pendaftar tahu yang harus diperbaiki.', 400, 'REASON_REQUIRED');
        }
        const result = action === 'approve_application'
          ? await approveApplication(authCtx, appId)
          : await rejectApplication(authCtx, appId, reason);
        await writeAdminLog(
          authCtx,
          action === 'approve_application' ? 'partner_approve' : 'partner_reject',
          'partner_application',
          appId,
          `${action === 'approve_application' ? 'Setujui' : 'Tolak'} pengajuan ${result.partnerType} ${result.applicantName || result.uid}` +
            (reason ? `: ${reason}` : '')
        );
        return sendSuccess(
          res,
          result,
          action === 'approve_application'
            ? 'Pengajuan disetujui. Akun mitra aktif dan terverifikasi.'
            : 'Pengajuan ditolak dengan alasan tercatat.'
        );
      }

      if (action === 'approve_lapak' || action === 'reject_lapak') {
        const lapakId = sanitizeText(body.lapakId || body.appId || '', 80);
        if (!lapakId) return sendError(res, 'ID lapak wajib diisi.', 400, 'BAD_REQUEST');
        const reason = sanitizeText(body.reason || '', 300);
        if (action === 'reject_lapak' && !reason) {
          return sendError(res, 'Alasan penolakan wajib diisi agar pemilik lapak tahu yang harus diperbaiki.', 400, 'REASON_REQUIRED');
        }
        const approve = action === 'approve_lapak';
        const result = await decideLapak(authCtx, lapakId, approve, reason);
        await writeAdminLog(authCtx, approve ? 'lapak_approve' : 'lapak_reject',
          'lapak_umkm', lapakId,
          `${approve ? 'Setujui' : 'Tolak'} Lapak UMKM ${result.name || lapakId}` + (reason ? `: ${reason}` : ''));
        return sendSuccess(res, result, approve
          ? 'Lapak UMKM disetujui dan terverifikasi. Komisi lapak 8%.'
          : 'Lapak UMKM ditolak dengan alasan tercatat.');
      }

      if (action === 'verify_user' || action === 'unverify_user') {
        const uid = sanitizeText(body.uid || '', 80);
        if (!uid) return sendError(res, 'UID pengguna wajib diisi.', 400, 'BAD_REQUEST');
        if (uid === authCtx.uid) {
          return sendError(res, 'Anda tidak bisa mengubah status verifikasi akun sendiri.', 400, 'SELF_ACTION_FORBIDDEN');
        }
        const userRef = db.collection('users').doc(uid);
        const snap = await userRef.get();
        if (!snap.exists) return sendError(res, 'Pengguna tidak ditemukan.', 404, 'NOT_FOUND');
        const target = snap.data() || {};
        if (!['driver', 'resto', 'lapak_umkm'].includes(target.role)) {
          return sendError(res, 'Status verifikasi hanya untuk akun driver/resto/lapak UMKM.', 400, 'NOT_PARTNER');
        }
        const verificationStatus = action === 'verify_user' ? 'verified' : 'pending';
        await userRef.update({
          verificationStatus,
          verifiedAt: action === 'verify_user' ? FieldValue.serverTimestamp() : null,
          verifiedBy: action === 'verify_user' ? authCtx.uid : null,
          updatedAt: FieldValue.serverTimestamp()
        });
        if (target.role === 'lapak_umkm') {
          // Samakan status profil lapak supaya katalog/mangkal membaca
          // keputusan yang sama dengan akunnya.
          const lapakQuery = await db.collection('resto_profiles')
            .where('ownerUid', '==', uid).limit(1).get();
          if (!lapakQuery.empty && (lapakQuery.docs[0].data() || {}).storeType === 'lapak_umkm') {
            await lapakQuery.docs[0].ref.update({
              verificationStatus,
              status: action === 'verify_user' ? 'active' : 'pending',
              updatedAt: FieldValue.serverTimestamp()
            });
          }
        }
        await writeAdminLog(
          authCtx,
          action,
          'user',
          uid,
          `${action === 'verify_user' ? 'Verifikasi' : 'Cabut verifikasi (jadi pending)'} ${target.role} ${target.name || target.email || uid}`
        );
        return sendSuccess(res, { uid, verificationStatus }, 'Status verifikasi diperbarui.');
      }

      return sendError(res, 'Aksi tidak dikenali.', 400, 'UNKNOWN_ACTION');
    }

    return methodNotAllowed(res, ['GET', 'POST']);
  } catch (err) {
    if (err && err.code === 'NOT_FOUND') return sendError(res, 'Pengajuan tidak ditemukan.', 404, 'NOT_FOUND');
    if (err && err.code === 'USER_NOT_FOUND') return sendError(res, 'Akun pendaftar tidak ditemukan.', 404, 'USER_NOT_FOUND');
    if (err && err.code === 'ALREADY_REVIEWED') return sendError(res, 'Pengajuan ini sudah diputuskan sebelumnya.', 409, 'ALREADY_REVIEWED');
    if (err && err.code === 'INVALID_APPLICATION') return sendError(res, 'Data pengajuan tidak lengkap.', 400, 'INVALID_APPLICATION');
    return fail(res, err, '[ADMIN_PARTNERS_ERROR]');
  }
};
