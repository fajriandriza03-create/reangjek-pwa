const { db } = require('../_lib/firebaseAdmin');
const { sendSuccess, methodNotAllowed } = require('../_lib/responseHelper');

/**
 * Konfigurasi publik untuk frontend (tanpa secret).
 * Sumber: dokumen Firestore settings/general|app|config (field whitelist saja)
 * atau env ADMIN_WHATSAPP_NUMBER. Kalau belum diatur, adminWhatsapp = null
 * dan frontend menampilkan pesan jujur, bukan nomor dummy.
 */
function cleanPhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  if (digits.length < 9 || digits.length > 15) return null;
  return digits;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') {
    return methodNotAllowed(res, ['GET']);
  }

  let adminWhatsapp = cleanPhone(process.env.ADMIN_WHATSAPP_NUMBER);

  if (!adminWhatsapp) {
    for (const docId of ['general', 'app', 'config']) {
      try {
        const snap = await db.collection('settings').doc(docId).get();
        if (!snap.exists) continue;
        const data = snap.data() || {};
        adminWhatsapp = cleanPhone(data.adminWhatsapp || data.whatsapp || data.csPhone);
        if (adminWhatsapp) break;
      } catch (_) {
        // Konfigurasi bersifat opsional: jangan buat beranda error 500.
        break;
      }
    }
  }

  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300');
  return sendSuccess(res, { adminWhatsapp });
};
