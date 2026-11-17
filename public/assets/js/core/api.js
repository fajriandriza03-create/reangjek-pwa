/**
 * Wrapper Fetch API ReangJek
 * Menyisipkan Firebase ID Token otomatis ke setiap request /api/*
 */
(function () {
  async function waitForCurrentUser(timeoutMs = 5000) {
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

  async function request(endpoint, options = {}) {
    const user = await waitForCurrentUser();
    if (!user) {
      window.location.replace('/index.html');
      throw new Error('Sesi login berakhir. Mengarahkan ke halaman masuk...');
    }

    const token = await user.getIdToken(Boolean(options.forceRefreshToken));
    const isFormData = options.body instanceof FormData;

    const headers = {
      Authorization: `Bearer ${token}`,
      ...(options.headers || {})
    };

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
      payload = { ok: false, message: 'Respon server tidak valid.' };
    }

    if (response.status === 401 && !options._retried) {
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
    get(endpoint) {
      return request(endpoint, { method: 'GET' });
    },
    post(endpoint, body) {
      return request(endpoint, { method: 'POST', body });
    },
    put(endpoint, body) {
      return request(endpoint, { method: 'PUT', body });
    },
    delete(endpoint, body) {
      return request(endpoint, { method: 'DELETE', body });
    },
    upload(endpoint, formData) {
      return request(endpoint, { method: 'POST', body: formData });
    }
  };
})();
