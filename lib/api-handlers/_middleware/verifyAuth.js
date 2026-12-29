const { auth, db, FieldValue } = require('../_lib/firebaseAdmin');
const { sendError } = require('../_lib/responseHelper');
const { logActivity } = require('../shared/activity-log');

async function verifyAuth(req, res) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      sendError(res, 'Token autentikasi tidak ditemukan. Silakan login ulang.', 401, 'UNAUTHORIZED');
      return null;
    }

    const idToken = authHeader.slice(7).trim();
    if (!idToken) {
      sendError(res, 'Format token autentikasi tidak valid.', 401, 'INVALID_TOKEN');
      return null;
    }

    const decodedToken = await auth.verifyIdToken(idToken, true);
    const uid = decodedToken.uid;
    const email = (decodedToken.email || '').toLowerCase().trim();

    const userRef = db.collection('users').doc(uid);
    const userSnap = await userRef.get();

    let userData;
    let isNewUser = false;

    if (!userSnap.exists) {
      // Peran HANYA dari dokumen uid sendiri. Email yang sama di dokumen
      // uid lain TIDAK boleh dipinjam (bisa jadi akun admin/mitra orang
      // lain atau akun lama), dan token valid mana pun tidak otomatis
      // jadi peran tinggi: akun baru selalu customer. Naik peran hanya
      // lewat pengajuan + persetujuan super admin di dokumen uid ini.
      isNewUser = true;
      userData = {
        uid,
        email,
        name: decodedToken.name || email.split('@')[0] || 'Warga Indramayu',
        phone: decodedToken.phone_number || '',
        role: 'customer',
        status: 'active',
        photoUrl: decodedToken.picture || '',
        rewardPoints: 0,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      };

      try {
        // create(), bukan set(): balapan dua login pertama tidak boleh
        // menimpa dokumen yang baru dibuat/dinaikkan perannya.
        await userRef.create(userData);
      } catch (createErr) {
        const freshSnap = await userRef.get();
        if (!freshSnap.exists) throw createErr;
        userData = freshSnap.data();
        isNewUser = false;
      }
      if (isNewUser) {
        await logActivity(
          { uid, email, name: userData.name, role: 'customer' },
          'account_created',
          'Akun baru dibuat (daftar / masuk pertama kali).',
          { targetType: 'user', targetId: uid }
        );
      }
    } else {
      userData = userSnap.data();
      isNewUser = false;
    }

    if (userData.status === 'suspended' || userData.status === 'banned') {
      sendError(
        res,
        'Akun ReangJek Anda sedang dinonaktifkan sementara. Hubungi Admin Operasional Indramayu.',
        403,
        'ACCOUNT_SUSPENDED'
      );
      return null;
    }

    return {
      uid,
      email,
      decodedToken,
      user: userData,
      isNewUser
    };
  } catch (err) {
    const code = err?.code || '';
    if (code === 'auth/id-token-expired' || code === 'auth/id-token-revoked') {
      sendError(res, 'Sesi login Anda telah berakhir. Silakan masuk kembali.', 401, 'TOKEN_EXPIRED');
      return null;
    }
    sendError(res, 'Gagal memverifikasi identitas akun.', 401, 'AUTH_FAILED');
    return null;
  }
}

module.exports = {
  verifyAuth
};
