const { auth, db, FieldValue } = require('../_lib/firebaseAdmin');
const { sendError } = require('../_lib/responseHelper');

/**
 * Middleware Verifikasi Firebase ID Token (Bearer JWT)
 * Memastikan tidak ada akses anonim ke backend ReangJek.
 */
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

    // Verifikasi tanda tangan kriptografis token via Firebase Admin SDK
    const decodedToken = await auth.verifyIdToken(idToken, true);
    const uid = decodedToken.uid;
    const email = (decodedToken.email || '').toLowerCase();

    const userRef = db.collection('users').doc(uid);
    const userSnap = await userRef.get();

    let userData;
    if (!userSnap.exists) {
      // Auto-register user baru saat pertama kali memanggil API
      const initialSuperAdmin = (process.env.INITIAL_SUPER_ADMIN_EMAIL || '').toLowerCase().trim();
      const assignedRole = initialSuperAdmin && email === initialSuperAdmin ? 'super_admin' : 'customer';

      userData = {
        uid,
        email,
        name: decodedToken.name || email.split('@')[0] || 'Warga Indramayu',
        phone: decodedToken.phone_number || '',
        role: assignedRole,
        status: 'active',
        photoUrl: decodedToken.picture || '',
        rewardPoints: 0,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      };

      await userRef.set(userData);
    } else {
      userData = userSnap.data();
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
      user: userData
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
