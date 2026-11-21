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
      try {
        const result = await authInstance.signInWithPopup(googleProvider);
        return result.user;
      } catch (err) {
        const code = (err && err.code) || "";
        if (
          code === "auth/popup-blocked" ||
          code === "auth/popup-closed-by-user" ||
          code === "auth/cancelled-popup-request" ||
          code === "auth/operation-not-supported-in-this-environment" ||
          code === "auth/network-request-failed"
        ) {
          await authInstance.signInWithRedirect(googleProvider);
          return null;
        }
        throw err;
      }
    },
    async consumeRedirectResult() {
      try {
        const res = await authInstance.getRedirectResult();
        return (res && res.user) || authInstance.currentUser || null;
      } catch (_) {
        return authInstance.currentUser || null;
      }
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
  if (typeof authInstance.getRedirectResult === "function") {
    authInstance.getRedirectResult().catch(function () {});
  }
})();
