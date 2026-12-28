/**
 * Narator CS AI ReangJek — endpoint POST /api/shared/tts
 *
 * Kenapa server, bukan speechSynthesis HP: di Brave Android suara bawaan
 * browser sering tidak tersedia sama sekali (voice TTS sistem kosong),
 * jadi speaker dipencet tidak bunyi. Di sini server yang membuat audio
 * MP3, HP tinggal memutarnya seperti lagu — bunyi di browser apa pun.
 *
 * Penyedia: layanan baca teks Google Translate (translate_tts), gratis
 * tanpa kunci dan tanpa kartu, mendukung Bahasa Indonesia dan English.
 * JUJUR soal syaratnya: ini bukan API resmi berbayar Google Cloud TTS,
 * tidak ada jaminan uptime/kuota, dan Google bisa membatasi sewaktu-
 * waktu. Karena itu pemakaian dijaga kecil: hanya jawaban CS pendek,
 * batas panjang, batas laju per IP, teks sensitif disamarkan dulu.
 * Bila nanti ReangJek komersial ramai, ganti ke API resmi berbayar
 * atau kunci gratis layanan TTS lain lewat env — jangan besarkan
 * pemakaian jalur ini diam-diam.
 *
 * Privasi: nomor HP, OTP, kata sandi, email, tautan disamarkan SEBELUM
 * teks dikirim ke penyedia. Teks tidak disimpan dan tidak dicatat di log.
 */
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendError } = require('../_lib/responseHelper');

const MAKS_KARAKTER = 700;      // jawaban CS pendek saja
const MAKS_PER_POTONGAN = 180;  // batas layanan per permintaan
const BAHASA_SAH = { dermayu: 'id', indonesia: 'id', english: 'en' };

function samarkanSensitif(teks) {
  return String(teks || '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, ' ')
    .replace(/(?:\+?62|0)8\d[\d\s-]{7,}\d/g, ' nomor hape ')
    .replace(/\b\d{4,8}\b/g, ' kode ')
    .replace(/\b(kata sandi|password|sandi|pin)\s*[:=]?\s*\S+/gi, '$1 disamarkan')
    .replace(/\s+/g, ' ')
    .trim();
}

function potongTeks(teks) {
  const potongan = [];
  let sisa = teks;
  while (sisa.length > MAKS_PER_POTONGAN) {
    let batas = sisa.lastIndexOf('. ', MAKS_PER_POTONGAN);
    if (batas < 60) batas = sisa.lastIndexOf(', ', MAKS_PER_POTONGAN);
    if (batas < 60) batas = sisa.lastIndexOf(' ', MAKS_PER_POTONGAN);
    if (batas < 60) batas = MAKS_PER_POTONGAN;
    potongan.push(sisa.slice(0, batas + 1).trim());
    sisa = sisa.slice(batas + 1).trim();
  }
  if (sisa) potongan.push(sisa);
  return potongan.filter(Boolean);
}

async function ambilAudioPotongan(potongan, tl) {
  const url = 'https://translate.google.com/translate_tts?' + new URLSearchParams({
    ie: 'UTF-8', client: 'tw-ob', tl, q: potongan
  }).toString();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) ReangJekPWA' },
      signal: ctrl.signal
    });
    if (!r.ok) throw new Error('TTS_HTTP_' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    // MP3 valid mulai frame sync 0xFF 0xFx; selain itu anggap gagal.
    if (buf.length < 500 || buf[0] !== 0xff || (buf[1] & 0xe0) !== 0xe0) {
      throw new Error('TTS_AUDIO_TIDAK_VALID');
    }
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendError(res, 'Metode tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  }
  if (!checkRateLimit(req, res, { prefix: 'cs_tts', maxRequests: 20, windowMs: 60000 })) {
    return;
  }
  try {
    const bahasa = String((req.body && req.body.bahasa) || 'dermayu').toLowerCase();
    const tl = BAHASA_SAH[bahasa] || 'id';
    const teks = samarkanSensitif(req.body && req.body.teks).slice(0, MAKS_KARAKTER);
    if (!teks) return sendError(res, 'Teks wajib diisi.', 400, 'BAD_REQUEST');

    const potongan = potongTeks(teks);
    const bagian = [];
    for (const p of potongan) {
      bagian.push(await ambilAudioPotongan(p, tl));
    }
    const audio = Buffer.concat(bagian);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', String(audio.length));
    res.setHeader('Cache-Control', 'private, max-age=3600');
    return res.status(200).send(audio);
  } catch (e) {
    // Sebab singkat saja ke pengguna, tanpa data teknis mentah.
    return sendError(res, 'Suara belum bisa dibuat. Coba lagi ya.', 502, 'TTS_GAGAL');
  }
};

module.exports._test = { samarkanSensitif, potongTeks, MAKS_KARAKTER };
