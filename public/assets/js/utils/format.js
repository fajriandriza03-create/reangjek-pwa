/**
 * Utilitas Format Rupiah, Jarak, Waktu WIB, Toast Alert, & Kompresi Foto
 */
(function () {
  // Terapkan tema tersimpan sejak awal
  const savedTheme = localStorage.getItem('rj_theme') || 'dark';
  document.documentElement.setAttribute('data-theme', savedTheme);

  function getToastContainer() {
    let container = document.getElementById('rjToastContainer');
    if (!container) {
      container = document.createElement('div');
      container.id = 'rjToastContainer';
      container.className = 'rj-toast-container';
      document.body.appendChild(container);
    }
    return container;
  }

  window.ReangUtil = {
    rupiah(amount) {
      const num = Number(amount || 0);
      return 'Rp ' + num.toLocaleString('id-ID');
    },

    km(distance) {
      return `${Number(distance || 0).toFixed(1)} km`;
    },

    formatTimeWIB(isoOrTimestamp) {
      if (!isoOrTimestamp) return '-';
      let date;
      if (isoOrTimestamp._seconds) {
        date = new Date(isoOrTimestamp._seconds * 1000);
      } else {
        date = new Date(isoOrTimestamp);
      }
      if (Number.isNaN(date.getTime())) return '-';
      return date.toLocaleString('id-ID', {
        timeZone: 'Asia/Jakarta',
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit'
      }) + ' WIB';
    },

    toast(message, type = 'success', durationMs = 3200) {
      const container = getToastContainer();
      const el = document.createElement('div');
      el.className = `rj-toast ${type === 'error' ? 'error' : ''}`;
      el.textContent = message;
      container.appendChild(el);

      setTimeout(() => {
        el.style.opacity = '0';
        el.style.transition = 'opacity 0.2s ease';
        setTimeout(() => el.remove(), 220);
      }, durationMs);
    },

    toggleTheme() {
      const current = document.documentElement.getAttribute('data-theme') || 'dark';
      const next = current === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('rj_theme', next);
      return next;
    },

    /**
     * Kompres gambar sebelum diunggah (bukti transfer TF/QRIS atau foto POD)
     * Menghasilkan Blob JPEG ringan (< 500KB) agar hemat kuota warga Indramayu
     */
    async compressImage(file, maxWidth = 1080, quality = 0.78) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Gagal membaca file gambar.'));
        reader.onload = (e) => {
          const img = new Image();
          img.onerror = () => reject(new Error('Format gambar tidak valid.'));
          img.onload = () => {
            let width = img.width;
            let height = img.height;
            if (width > maxWidth) {
              height = Math.round((height * maxWidth) / width);
              width = maxWidth;
            }
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, width, height);

            canvas.toBlob(
              (blob) => {
                if (!blob) {
                  reject(new Error('Gagal mengompresi gambar.'));
                  return;
                }
                resolve(blob);
              },
              'image/jpeg',
              quality
            );
          };
          img.src = e.target.result;
        };
        reader.readAsDataURL(file);
      });
    },

    escapeHtml(str) {
      if (typeof str !== 'string') return '';
      return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    }
  };
})();
