window.ReangSafe = {
  escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  },

  compressImageFile(file, maxWidth = 1024, quality = 0.78) {
    return new Promise((resolve, reject) => {
      if (!file) return reject(new Error('File foto belum dipilih.'));
      const allowed = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
      if (!allowed.includes(file.type)) {
        return reject(new Error('Format ditolak demi keamanan. Gunakan foto JPG, PNG, atau WEBP.'));
      }
      if (file.size > 10 * 1024 * 1024) {
        return reject(new Error('Ukuran file mentah maksimal 10 MB.'));
      }
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Gagal membaca file gambar.'));
      reader.onload = (ev) => {
        const img = new Image();
        img.onerror = () => reject(new Error('File gambar tidak valid atau rusak.'));
        img.onload = () => {
          let w = img.width;
          let h = img.height;
          if (w > maxWidth) {
            h = Math.round((h * maxWidth) / w);
            w = maxWidth;
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          // Re-encode bersih ke JPEG menghapus EXIF & potensi payload tersembunyi
          const cleanDataUrl = canvas.toDataURL('image/jpeg', quality);
          resolve(cleanDataUrl);
        };
        img.src = ev.target.result;
      };
      reader.readAsDataURL(file);
    });
  }
};
