/**
 * Role-Based Access Control (RBAC) Frontend Page Guard
 * Mencegah user membuka halaman dashboard role lain secara langsung.
 */
(function () {
  const ROLE_HOME = {
    resto: '/resto',
    driver: '/driver',
    lapak_umkm: '/lapak-umkm',
    admin_ops: '/admin-ops',
    super_admin: '/admin',
    customer: '/'
  };

  window.ReangGuard = {
    /**
     * Lindungi halaman sesuai daftar role yang diizinkan
     * @param {string[]} allowedRoles
     * @returns {Promise<{ user: object, partnerProfile: object|null }>}
     */
    async protect(allowedRoles = []) {
      try {
        const res = await window.ReangApi.get('/api/auth/session');
        const user = res.data.user;
        localStorage.setItem('rj_user_profile', JSON.stringify(user));

        if (allowedRoles.length > 0 && !allowedRoles.includes(user.role)) {
          const target = ROLE_HOME[user.role] || '/';
          window.location.replace(target);
          throw new Error('Mengarahkan ke dashboard sesuai peran akun...');
        }

        return {
          user,
          partnerProfile: res.data.partnerProfile || null
        };
      } catch (err) {
        if ((err.status === 401 || err.status === 403)
            && window.ReangAuth && window.ReangAuth.signOut) {
          await window.ReangAuth.signOut();
        }
        throw err;
      }
    }
  };
})();
