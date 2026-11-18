function sanitizeText(input, maxLen = 500) {
  if (input === null || input === undefined) return '';
  return String(input)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, maxLen);
}

function validateSafeImageDataUrl(dataUrl, maxBytes = 950000) {
  if (!dataUrl || typeof dataUrl !== 'string') {
    return { valid: false, error: 'File gambar wajib disertakan.' };
  }
  const trimmed = dataUrl.trim();
  // Hanya izinkan raster image aman (JPEG, PNG, WEBP) - Blokir SVG/HTML/JS/PDF
  const allowedHeader = /^data:image\/(jpeg|jpg|png|webp);base64,/i;
  if (!allowedHeader.test(trimmed)) {
    return { valid: false, error: 'Format file ditolak demi keamanan. Gunakan foto JPG, PNG, atau WEBP.' };
  }
  const base64Part = trimmed.split(',')[1] || '';
  if (!/^[A-Za-z0-9+/=]+$/.test(base64Part)) {
    return { valid: false, error: 'Data gambar rusak atau tidak valid.' };
  }
  const approxBytes = Math.ceil((base64Part.length * 3) / 4);
  if (approxBytes > maxBytes) {
    return { valid: false, error: 'Ukuran foto melebihi batas maksimal 900 KB.' };
  }
  return { valid: true, cleanDataUrl: trimmed };
}

module.exports = { sanitizeText, validateSafeImageDataUrl };
