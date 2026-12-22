/* Kunci login ReangJek: tamu hanya melihat-lihat, fitur wajib login.
   Sapaan nama hanya untuk yang sudah login, sesuai nama akun. */
(function () {
  'use strict';
  var path = location.pathname.replace(/\/+$/, '') || '/';
  var HALAMAN_TERKUNCI = ['/motor', '/jastip', '/paket', '/belanja', '/pesanan', '/dompet', '/profil'];
  var LABEL = {
    '/motor': 'ReangRide / ReangCar', '/makanan': 'ReangFood', '/jastip': 'ReangJastip',
    '/paket': 'ReangDelivery', '/belanja': 'ReangMart', '/pesanan': 'Pesanan',
    '/dompet': 'Dompet', '/profil': 'Profile'
  };

  var style = document.createElement('style');
  style.textContent =
    '.rj-kunci-badge{position:absolute;top:6px;right:6px;width:22px;height:22px;border-radius:50%;' +
    'background:#ffb300;color:#5b3b00;display:grid;place-items:center;box-shadow:0 2px 6px rgba(0,0,0,.18);z-index:3}' +
    '.rj-kunci-badge svg{width:13px;height:13px}' +
    '.mg-tile{position:relative}.mg-tab a{position:relative}' +
    '.mg-tab .rj-kunci-badge{top:2px;right:calc(50% - 24px);width:16px;height:16px}' +
    '.mg-tab .rj-kunci-badge svg{width:10px;height:10px}' +
    '#rjKunciToast{position:fixed;left:50%;bottom:104px;transform:translateX(-50%) translateY(16px);' +
    'background:#073b42;color:#fff;font-weight:700;font-size:14px;padding:12px 18px;border-radius:99px;' +
    'box-shadow:0 10px 28px rgba(0,0,0,.28);opacity:0;pointer-events:none;transition:.25s;z-index:9999;' +
    'max-width:88vw;text-align:center}' +
    '#rjKunciToast.tampil{opacity:1;transform:translateX(-50%) translateY(0)}' +
    '.mg-wallet-val{cursor:pointer}';
  document.head.appendChild(style);

  var toast = document.createElement('div');
  toast.id = 'rjKunciToast';
  toast.setAttribute('role', 'status');
  document.body.appendChild(toast);
  var toastTimer = null;
  function beriTahu() {
    toast.textContent = 'Masuk dulu untuk memakai fitur ini';
    toast.classList.add('tampil');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.classList.remove('tampil'); }, 2600);
  }

  /* Status login dari Firebase Auth (sumber kebenaran sesi). */
  var pengguna = null, statusDiketahui = false, penunggu = [];
  function tetapkan(u) {
    pengguna = u || null;
    if (!statusDiketahui) {
      statusDiketahui = true;
      penunggu.splice(0).forEach(function (f) { f(pengguna); });
    }
    terapkan();
  }
  function saatStatusDiketahui(f) {
    if (statusDiketahui) f(pengguna); else penunggu.push(f);
  }
  if (window.firebase && firebase.auth) {
    try { firebase.auth().onAuthStateChanged(tetapkan, function () { tetapkan(null); }); }
    catch (e) { tetapkan(null); }
  } else {
    tetapkan(null);
  }
  /* Jangan kunci selamanya bila Firebase lambat: anggap tamu setelah 6 detik. */
  setTimeout(function () { if (!statusDiketahui) tetapkan(null); }, 6000);

  function bukaLogin(target, label) {
    beriTahu();
    if (window.openLoginModal) {
      window.openLoginModal(target || '/profil', label || 'Layanan ReangJek');
    } else {
      location.href = '/?masuk=' + encodeURIComponent(target || path);
    }
  }

  function namaAkun() {
    var p = window.rjState && window.rjState.currentUserProfile;
    var nama = (p && p.name) || (pengguna && pengguna.displayName) || '';
    if (!nama) {
      try {
        var simpan = JSON.parse(localStorage.getItem('rj_user_profile') || 'null');
        if (simpan && simpan.name) nama = simpan.name;
      } catch (e) {}
    }
    return String(nama || '').trim().split(' ')[0];
  }

  var IKON_KUNCI = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" ' +
    'stroke-linecap="round" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/>' +
    '<path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';

  function pasangLencana() {
    document.querySelectorAll('.rj-kunci-badge').forEach(function (b) { b.remove(); });
    if (pengguna) return;
    document.querySelectorAll('.mg-tile, .mg-tab a').forEach(function (a) {
      var href = a.getAttribute('href') || '';
      var tujuan = href.split('?')[0].replace(/\/+$/, '') || '/';
      if (tujuan === '/') return;
      var b = document.createElement('span');
      b.className = 'rj-kunci-badge';
      b.innerHTML = IKON_KUNCI;
      b.setAttribute('aria-label', 'Terkunci, masuk dulu');
      a.appendChild(b);
    });
  }

  function terapkan() {
    if (!statusDiketahui) return;
    /* Halaman fitur dibuka langsung tanpa login: arahkan ke login. */
    if (!pengguna && HALAMAN_TERKUNCI.indexOf(path) >= 0) {
      location.replace('/?masuk=' + encodeURIComponent(path + location.search));
      return;
    }
    var hello = document.getElementById('mgHello');
    if (hello) {
      var nama = pengguna ? namaAkun() : '';
      hello.textContent = nama ? 'Halo, ' + nama + '!' : 'Halo, Warga Indramayu!';
    }
    var btn = document.getElementById('mgBtnMasuk');
    if (btn) btn.textContent = pengguna ? 'Profile Saya' : 'Masuk / Daftar';
    /* Saldo/point/voucher dummy hanya tampil bila sudah login. */
    document.querySelectorAll('.mg-wallet-val').forEach(function (el) {
      el.textContent = pengguna ? (el.getAttribute('data-dummy') || '') : 'Terkunci';
    });
    var aktivitas = document.getElementById('mgAktivitas');
    if (aktivitas) aktivitas.hidden = !pengguna;
    pasangLencana();
    /* Datang dari halaman terkunci: buka login, atau lanjut bila sudah login. */
    if (path === '/') {
      var masuk = new URLSearchParams(location.search).get('masuk');
      if (masuk && masuk.charAt(0) === '/') {
        history.replaceState(null, '', '/');
        if (pengguna) location.href = masuk;
        else bukaLogin(masuk, LABEL[masuk.split('?')[0]] || 'Layanan ReangJek');
      }
    }
  }

  /* Cegat ketukan fitur untuk tamu. Katalog makanan boleh dilihat,
     tetapi memesan (tambah/checkout/bayar) tetap terkunci. */
  document.addEventListener('click', function (e) {
    var tautan = e.target.closest ? e.target.closest('a[href]') : null;
    var tombol = e.target.closest ? e.target.closest('button') : null;
    var target = null, label = null;

    if (tautan) {
      var href = tautan.getAttribute('href') || '';
      var tujuan = href.split('?')[0].replace(/\/+$/, '') || '/';
      if (HALAMAN_TERKUNCI.indexOf(tujuan) >= 0 || tautan.hasAttribute('data-kunci')) {
        target = href; label = LABEL[tujuan] || 'Layanan ReangJek';
      }
    }
    if (!target && path === '/makanan' && tombol) {
      var teks = (tombol.textContent || '').toLowerCase();
      if (/tambah|pesan|checkout|bayar|keranjang|beli/.test(teks)) {
        target = '/makanan'; label = 'ReangFood';
      }
    }
    if (!target && path === '/' && tombol) {
      var t2 = (tombol.textContent || '').toLowerCase();
      if (/ambil hadiah|donasi sekarang|klaim|top ?up/.test(t2)) {
        target = '/dompet'; label = 'Promo ReangJek';
      }
    }
    if (!target && path === '/' && e.target.closest && e.target.closest('.mg-wallet')) {
      target = '/dompet'; label = 'Dompet';
    }
    if (!target) return;

    e.preventDefault();
    e.stopPropagation();
    saatStatusDiketahui(function (u) {
      if (u) location.href = target;
      else bukaLogin(target, label);
    });
  }, true);

  /* Tab bawah dibuat mangga.js; pasang lencana setelahnya. */
  new MutationObserver(function () {
    if (statusDiketahui && !pengguna &&
        document.querySelector('.mg-tab a') &&
        !document.querySelector('.mg-tab .rj-kunci-badge')) pasangLencana();
  }).observe(document.body, { childList: true });
})();
