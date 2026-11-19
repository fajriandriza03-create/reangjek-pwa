/**
 * Wrapper Fetch API ReangJek
 * Menyisipkan Firebase ID Token otomatis ke setiap request /api/*
 */
(function () {
  async function waitForCurrentUser(timeoutMs = 4000) {
    if (typeof firebase === 'undefined' || !firebase.auth) return null;
    if (firebase.auth().currentUser) {
      return firebase.auth().currentUser;
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        unsubscribe();
        resolve(null);
      }, timeoutMs);

      const unsubscribe = firebase.auth().onAuthStateChanged((user) => {
        clearTimeout(timer);
        unsubscribe();
        resolve(user);
      });
    });
  }

  function isOnLandingPage() {
    const p = window.location.pathname || '/';
    return p === '/' || p.endsWith('/index.html');
  }

  async function request(endpoint, options = {}) {
    const headers = { ...(options.headers || {}) };
    const isFormData = options.body instanceof FormData;

    if (!options.public) {
      const user = await waitForCurrentUser();
      if (!user) {
        if (!isOnLandingPage()) {
          window.location.replace('/index.html');
        }
        throw new Error('Sesi login belum aktif.');
      }
      const token = await user.getIdToken(Boolean(options.forceRefreshToken));
      headers.Authorization = `Bearer ${token}`;
    }

    if (!isFormData && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }

    const fetchOptions = {
      method: options.method || 'GET',
      headers
    };

    if (options.body !== undefined) {
      fetchOptions.body = isFormData ? options.body : JSON.stringify(options.body);
    }

    const response = await fetch(endpoint, fetchOptions);
    let payload = null;
    try {
      payload = await response.json();
    } catch (_) {
      payload = { ok: false, message: 'Koneksi ke server sedang sibuk (HTTP ' + response.status + '). Silakan coba muat ulang.' };
    }

    if (response.status === 401 && !options._retried && !options.public) {
      return request(endpoint, {
        ...options,
        forceRefreshToken: true,
        _retried: true
      });
    }

    if (!response.ok || !payload.ok) {
      const err = new Error(payload?.message || `Gagal memproses permintaan (${response.status})`);
      err.code = payload?.code || 'API_ERROR';
      err.status = response.status;
      throw err;
    }

    return payload;
  }

  window.ReangApi = {
    get(endpoint, options = {}) {
      return request(endpoint, { ...options, method: 'GET' });
    },
    post(endpoint, body, options = {}) {
      return request(endpoint, { ...options, method: 'POST', body });
    },
    put(endpoint, body, options = {}) {
      return request(endpoint, { ...options, method: 'PUT', body });
    },
    delete(endpoint, body, options = {}) {
      return request(endpoint, { ...options, method: 'DELETE', body });
    },
    upload(endpoint, formData, options = {}) {
      return request(endpoint, { ...options, method: 'POST', body: formData });
    }
  };
})();
