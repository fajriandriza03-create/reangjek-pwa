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
 * Ikuti Lapak UMKM.
 *
 * GET  /api/lapak/follow
 *      Pemilik lapak: jumlah pengikut + nama depan pengikut (maks 50).
 *      Nomor HP/email pengikut TIDAK pernah dikeluarkan ke lapak.
 * GET  /api/lapak/follow?lapakId=ID
 *      Pembeli yang login: status mengikuti + jumlah pengikut lapak itu.
 * POST /api/lapak/follow { action: 'FOLLOW' | 'UNFOLLOW', lapakId }
 *      Hanya akun customer; lapak harus terverifikasi (publik) dan
 *      pemilik tidak bisa mengikuti lapaknya sendiri.
 *
 * Koleksi lapak_follows, id dokumen `${lapakId}_${uid}` supaya satu
 * pembeli hanya bisa mengikuti satu lapak satu kali (idempoten).
 */

async function findLapakById(lapakId) {
  const snap = await db.collection('resto_profiles').doc(lapakId).get();
  if (!snap.exists) return null;
  const data = snap.data() || {};
  if (data.storeType !== 'lapak_umkm') return null;
  return { id: snap.id, data };
}

function isLapakPublic(data) {
  const st = String(data.status || '').trim().toLowerCase();
  const vs = String(data.verificationStatus || '').trim().toLowerCase();
  if (['suspended', 'rejected'].includes(st) || ['suspended', 'rejected'].includes(vs)) return false;
  return st === 'active' || st === 'verified' || vs === 'verified';
}

async function followerCount(lapakId) {
  try {
    const snap = await db.collection('lapak_follows')
      .where('lapakId', '==', lapakId).count().get();
    return snap.data().count || 0;
  } catch (_) {
    const snap = await db.collection('lapak_follows')
      .where('lapakId', '==', lapakId).limit(500).get();
    return snap.size;
  }
}

module.exports = async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;

  if (!checkRateLimit(req, res, { prefix: 'lapak_follow', maxRequests: 40, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  try {
    if (req.method === 'GET') {
      const lapakId = sanitizeText((req.query && req.query.lapakId) || '', 80);
      if (!lapakId) {
        // Daftar pengikut lapak sendiri (pemilik / super_admin lihat-lihat).
        if (!requireRole(authCtx, res, ['lapak_umkm', 'super_admin'])) return;
        const ownerUid = authCtx.user.role === 'super_admin'
          ? sanitizeText((req.query && req.query.ownerUid) || '', 128) || authCtx.uid
          : authCtx.uid;
        const ownQuery = await db.collection('resto_profiles')
          .where('ownerUid', '==', ownerUid).limit(1).get();
        if (ownQuery.empty || (ownQuery.docs[0].data() || {}).storeType !== 'lapak_umkm') {
          return sendError(res, 'Profil Lapak UMKM belum ditemukan. Daftarkan lapak dulu.', 404, 'LAPAK_NOT_FOUND');
        }
        const ownId = ownQuery.docs[0].id;
        const [count, listSnap] = await Promise.all([
          followerCount(ownId),
          db.collection('lapak_follows').where('lapakId', '==', ownId).limit(50).get()
        ]);
        const followers = listSnap.docs.map((d) => {
          const f = d.data() || {};
          return {
            firstName: String(f.followerFirstName || 'Pembeli').trim().split(/\s+/)[0],
            followedAt: f.createdAt || null
          };
        });
        return sendSuccess(res, { lapakId: ownId, followerCount: count, followers });
      }

      const lapak = await findLapakById(lapakId);
      if (!lapak || !isLapakPublic(lapak.data)) {
        return sendError(res, 'Lapak UMKM tidak ditemukan.', 404, 'LAPAK_NOT_FOUND');
      }
      const [count, mine] = await Promise.all([
        followerCount(lapakId),
        db.collection('lapak_follows').doc(`${lapakId}_${authCtx.uid}`).get()
      ]);
      return sendSuccess(res, {
        lapakId,
        name: lapak.data.name || 'Lapak UMKM',
        following: mine.exists,
        followerCount: count
      });
    }

    // POST FOLLOW / UNFOLLOW
    if (!requireRole(authCtx, res, ['customer'])) return;
    const body = req.body || {};
    const action = sanitizeText(body.action || '', 20).toUpperCase();
    const lapakId = sanitizeText(body.lapakId || '', 80);
    if (!['FOLLOW', 'UNFOLLOW'].includes(action) || !lapakId) {
      return sendError(res, 'Aksi ikuti lapak tidak valid.', 400, 'INVALID_ACTION');
    }
    const lapak = await findLapakById(lapakId);
    if (!lapak || !isLapakPublic(lapak.data)) {
      return sendError(res, 'Lapak UMKM tidak ditemukan.', 404, 'LAPAK_NOT_FOUND');
    }
    if (lapak.data.ownerUid === authCtx.uid) {
      return sendError(res, 'Pemilik tidak bisa mengikuti lapaknya sendiri.', 400, 'SELF_FOLLOW_FORBIDDEN');
    }

    const followRef = db.collection('lapak_follows').doc(`${lapakId}_${authCtx.uid}`);
    if (action === 'FOLLOW') {
      await followRef.set({
        lapakId,
        followerUid: authCtx.uid,
        followerFirstName: String(authCtx.user.name || 'Pembeli').trim().split(/\s+/)[0].slice(0, 40),
        createdAt: FieldValue.serverTimestamp()
      }, { merge: true });
      await logActivity(authCtx, 'lapak_followed',
        `Mengikuti Lapak UMKM "${lapak.data.name || lapakId}".`,
        { targetType: 'lapak', targetId: lapakId });
    } else {
      await followRef.delete();
      await logActivity(authCtx, 'lapak_unfollowed',
        `Berhenti mengikuti Lapak UMKM "${lapak.data.name || lapakId}".`,
        { targetType: 'lapak', targetId: lapakId });
    }
    return sendSuccess(res, {
      lapakId,
      following: action === 'FOLLOW',
      followerCount: await followerCount(lapakId)
    }, action === 'FOLLOW'
      ? 'Lapak diikuti. Kamu akan tahu saat lapak ini mulai mangkal.'
      : 'Berhenti mengikuti lapak ini.');
  } catch (err) {
    console.error('[LAPAK_FOLLOW_ERROR]', err && err.message ? err.message : err);
    return sendError(res, 'Gagal memproses ikuti lapak. Coba lagi sebentar.', 500, 'LAPAK_FOLLOW_ERROR');
  }
};
