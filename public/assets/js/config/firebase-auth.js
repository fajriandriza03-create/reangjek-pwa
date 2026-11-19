/**
 * Konfigurasi Publik Firebase Authentication ReangJek
 * ZERO-FRONTEND-DATABASE:
 * File ini HANYA menginisialisasi Firebase Auth (Google Sign-In).
 * Tidak ada Firestore SDK maupun API Key Google Maps di frontend.
 */
(function () {
  // Ganti nilai di bawah ini dengan Web App Config dari Firebase Console Anda
  const FIREBASE_PUBLIC_CONFIG = {
    apiKey: 'AIzaSyC8lc41I1pfEk7rJb8k5Dnzx0S85SRbwNU',
    authDomain: 'reangjek.firebaseapp.com',
    projectId: 'reangjek',
    appId: '1:235894450409:web:3fb274d8f7edbfa47e2878'
  };

  if (!firebase.apps.length) {
    firebase.initializeApp(FIREBASE_PUBLIC_CONFIG);
  }

  const authInstance = firebase.auth();
  authInstance.setPersistence(firebase.auth.Auth.Persistence.LOCAL);

  const googleProvider = new firebase.auth.GoogleAuthProvider();
  googleProvider.setCustomParameters({
    prompt: 'select_account'
  });

  window.ReangAuth = {
    auth: authInstance,

    async signInWithGoogle() {
      const result = await authInstance.signInWithPopup(googleProvider);
      if (result && result.user) {
        const u = result.user;
        try {
          localStorage.setItem('rj_user_profile', JSON.stringify({
            uid: u.uid,
            email: u.email || '',
            name: u.displayName || (u.email || '').split('@')[0] || 'Pelanggan',
            photoURL: u.photoURL || ''
          }));
        } catch (_) {}
        window.dispatchEvent(new CustomEvent('reang:auth-changed', { detail: u }));
      }
      return result.user;
    },

    async getIdToken(forceRefresh = false) {
      const user = authInstance.currentUser;
      if (!user) {
        throw new Error('Sesi login belum aktif.');
      }
      return await user.getIdToken(forceRefresh);
    },

    async signOut() {
      localStorage.removeItem('rj_user_profile');
      await authInstance.signOut();
      window.location.replace('/index.html');
    }
  };
})();
