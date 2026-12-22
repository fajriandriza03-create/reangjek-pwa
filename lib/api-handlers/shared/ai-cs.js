/**
 * CS AI ReangJek — endpoint POST /api/shared/ai-cs
 *
 * Otak utama: Cloudflare Workers AI (Workers Free, 10.000 Neurons/hari,
 * tanpa kartu; kelebihan kuota gagal, bukan jadi tagihan; zero data
 * retention). Cadangan: Groq bila GROQ_API_KEY ada. Bila kunci kosong /
 * kuota habis / AI gagal: jawab template FAQ resmi (pencocokan kata
 * kunci), jadi CS tidak pernah mati dan tetap Rp0.
 *
 * Gemini SENGAJA tidak dipakai untuk CS yang menyentuh order: tier
 * gratisnya memakai data untuk memperbaiki produk Google dan bisa
 * ditinjau manusia.
 *
 * Privasi (tetap wajib, apa pun penyedianya):
 * - Nomor HP / wa.me / tautan kontak luar disaring dari input SEBELUM
 *   dikirim ke AI.
 * - Konteks hanya FAQ resmi ReangJek + status order terakhir MILIK
 *   pengguna sendiri (layanan, status, total, tanggal). Tanpa alamat,
 *   nomor, bukti bayar, nama driver, atau data orang lain.
 * - Kunci API hanya dari env Vercel (CLOUDFLARE_ACCOUNT_ID +
 *   CLOUDFLARE_API_TOKEN, cadangan GROQ_API_KEY), tidak pernah dikirim
 *   ke HP pengguna.
 * - Log aktivitas tanpa isi chat.
 */
const { db } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { checkRateLimit } = require('../_lib/rateLimiter');
const { sendSuccess, sendError } = require('../_lib/responseHelper');
const { sanitizeText } = require('../_lib/securityGuard');
const { logActivity } = require('./activity-log');

/* ---------------- FAQ resmi ReangJek (satu-satunya sumber jawaban) ---------------- */
const FAQ = [
  {
    kunci: ['tarif', 'harga', 'ongkir', 'biaya', 'berapa'],
    jawab: 'Tarif ReangJek dihitung otomatis di aplikasi sebelum kamu pesan, jadi total yang tampil adalah yang kamu bayar. Tarif dasar dan per kilometer diatur pemilik di panel super admin, bisa berbeda tiap layanan (Motor, Mobil, Makanan, Belanja, Jastip, Paket). Kalau total terasa tidak masuk akal, jangan pesan dulu dan hubungi pemilik lewat tombol "Hubungi pemilik".'
  },
  {
    kunci: ['bayar', 'pembayaran', 'qris', 'tunai', 'transfer', 'cash'],
    jawab: 'Pembayaran ReangJek bisa Tunai ke driver, Transfer Bank, atau QRIS resmi ReangJek. Untuk QRIS, bayar nominal persis yang tampil di aplikasi (ada kode unik di belakangnya) supaya pembayaranmu mudah dicocokkan. Status lunas tidak otomatis; pembayaran dicek dulu oleh pemilik.'
  },
  {
    kunci: ['pesan', 'order', 'cara', 'gimana', 'bagaimana'],
    jawab: 'Cara pesan: pilih layanan di beranda (Motor, Makanan, Mobil, Jastip, Express/Paket, Belanja), isi titik jemput dan tujuan atau pilih menu, lihat total tarif, lalu tekan tombol pesan. Aplikasi akan mencarikan driver dan status pesananmu tampil di aplikasi.'
  },
  {
    kunci: ['batal', 'cancel', 'membatalkan'],
    jawab: 'Pesanan bisa dibatalkan dari aplikasi selama belum berjalan, dengan memilih alasan pembatalan. Kalau driver sudah dalam perjalanan atau makanan sudah dibuat, pembatalan bisa dikenai ketentuan pemilik. Kalau ragu, hubungi pemilik lewat tombol "Hubungi pemilik".'
  },
  {
    kunci: ['driver', 'lama', 'menunggu', 'tidak dapat', 'belum dapat'],
    jawab: 'Kalau driver belum ditemukan, tunggu sebentar karena aplikasi terus mencari driver terdekat yang sedang online. Pastikan titik jemputmu benar dan HP ada sinyal. Kalau terlalu lama, kamu bisa batalkan dan coba lagi, atau hubungi pemilik.'
  },
  {
    kunci: ['status', 'pesanan saya', 'order saya', 'sampai mana'],
    jawab: 'Status pesanan terakhirmu ada di konteks akunmu. Kalau belum ada pesanan, buat pesanan dulu dari beranda. Status berubah otomatis: mencari driver, driver menuju titik jemput, perjalanan, sampai selesai.'
  },
  {
    kunci: ['mitra', 'daftar driver', 'jadi driver', 'gabung', 'restoran', 'toko', 'jualan'],
    jawab: 'Untuk jadi mitra driver atau restoran, daftar lewat menu mitra di aplikasi lalu tunggu verifikasi pemilik. Dokumen identitas diverifikasi manual oleh pemilik, tidak disimpan di aplikasi. Jangan kirim foto KTP/SIM ke chat mana pun kecuali diminta langsung oleh pemilik.'
  },
  {
    kunci: ['wilayah', 'area', 'indramayu', 'kecamatan', 'jangkauan'],
    jawab: 'ReangJek melayani Kabupaten Indramayu. Titik di luar wilayah layanan akan ditolak aplikasi dengan keterangan jelas.'
  },
  {
    kunci: ['promo', 'diskon', 'kupon', 'voucher'],
    jawab: 'Promo yang sedang jalan tampil di beranda bagian Promo & Info Spesial. Kode promo dimasukkan saat pesan dan potongannya dihitung server, jadi total akhir selalu yang tampil sebelum kamu konfirmasi.'
  },
  {
    kunci: ['komplain', 'kecewa', 'marah', 'penipuan', 'ditipu', 'hilang', 'rusak', 'kecelakaan', 'darurat', 'sos'],
    jawab: 'Maaf atas kejadian itu. Untuk keluhan serius, keselamatan, atau barang hilang/rusak, ini harus ditangani langsung oleh pemilik. Tekan tombol "Hubungi pemilik" di bawah, ceritakan nomor pesanan dan kejadiannya. Bila ada bahaya langsung, hubungi layanan darurat setempat dulu.',
    eskalasi: true
  }
];

const JAWABAN_UMUM =
  'Halo, saya CS ReangJek. Saya bisa bantu soal tarif, cara pesan, pembayaran Tunai/Transfer/QRIS, status pesanan, pembatalan, dan pendaftaran mitra. ' +
  'Coba tanya dengan kata sederhana, misalnya "berapa tarif motor" atau "status pesanan saya". ' +
  'Kalau pertanyaanmu di luar itu, tekan tombol "Hubungi pemilik" supaya dibantu langsung oleh pemilik.';

/* ---------------- Penyaringan data pribadi ---------------- */
function saringInput(raw) {
  let s = String(raw || '');
  // Tautan kontak luar
  s = s.replace(/(https?:\/\/)?(wa\.me|api\.whatsapp\.com|t\.me|instagram\.com|facebook\.com)\/\S*/gi, '[tautan disembunyikan]');
  // Nomor HP Indonesia berbagai format: +62/62/0 8xx dengan spasi/titik/strip
  s = s.replace(/(\+?62|0)[\s.\-]?8(?:[\s.\-]?\d){7,12}/g, '[nomor disembunyikan]');
  // Deretan angka panjang lain (rekening, dsb.) 10+ digit
  s = s.replace(/\b\d[\d\s.\-]{9,}\d\b/g, '[angka disembunyikan]');
  // Email
  s = s.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email disembunyikan]');
  return s.replace(/\s+/g, ' ').trim().slice(0, 600);
}

const POLA_ORDER_SENDIRI = /(status|pesanan|order|driver|kurir|paket|makanan) (saya|ku|aku)|pesanan saya|order saya|sampai mana|driver saya|kurir saya|punya saya/i;
const JAWABAN_TAMU_ORDER =
  'Untuk tanya status pesananmu sendiri, masuk dulu ya supaya CS bisa melihat pesanan milikmu. ' +
  'Tekan tombol masuk di halaman ini, lalu tanya lagi. Untuk pertanyaan umum tentang ReangJek, kamu bisa tanya di sini tanpa masuk.';

function jawabTemplate(pertanyaan, tamu) {
  if (tamu && POLA_ORDER_SENDIRI.test(String(pertanyaan || ''))) {
    return { jawaban: JAWABAN_TAMU_ORDER, eskalasi: false, sumber: 'template', perluLogin: true };
  }
  const q = String(pertanyaan || '').toLowerCase();
  for (const item of FAQ) {
    if (item.kunci.some(k => q.includes(k))) {
      return { jawaban: item.jawab, eskalasi: !!item.eskalasi, sumber: 'template' };
    }
  }
  return { jawaban: JAWABAN_UMUM, eskalasi: false, sumber: 'template' };
}

/* ---------------- Konteks order milik sendiri (field aman saja) ---------------- */
const STATUS_ID = {
  waiting_resto: 'menunggu restoran menerima',
  searching_driver: 'mencari driver',
  driver_assigned: 'driver ditemukan',
  driver_arriving: 'driver menuju titik jemput',
  in_progress: 'sedang berjalan',
  on_delivery: 'sedang diantar',
  completed: 'selesai',
  cancelled: 'dibatalkan'
};

async function konteksOrderTerakhir(uid) {
  try {
    const snap = await db.collection('orders')
      .where('customerId', '==', uid)
      .limit(20).get();
    if (snap.empty) return 'Pengguna belum punya pesanan.';
    const docs = snap.docs.map(d => d.data() || {});
    docs.sort((a, b) => {
      const ta = a.createdAt && a.createdAt.toMillis ? a.createdAt.toMillis() : 0;
      const tb = b.createdAt && b.createdAt.toMillis ? b.createdAt.toMillis() : 0;
      return tb - ta;
    });
    const o = docs[0];
    const tanggal = o.createdAt && o.createdAt.toDate
      ? o.createdAt.toDate().toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta' })
      : 'tidak diketahui';
    const total = Number(o.totalAmount || 0);
    return 'Pesanan terakhir pengguna: layanan ' + String(o.serviceType || 'tidak diketahui') +
      ', status ' + (STATUS_ID[String(o.status || '')] || String(o.status || 'tidak diketahui')) +
      ', total Rp' + total.toLocaleString('id-ID') + ', tanggal ' + tanggal + '.';
  } catch (e) {
    return 'Status pesanan pengguna tidak bisa dibaca saat ini.';
  }
}

function promptSistem(konteksOrder, tamu) {
  const faqTeks = FAQ.map((f, i) => (i + 1) + '. ' + f.jawab).join('\n');
  return [
    'Kamu CS ReangJek, layanan ojek dan antar makanan lokal Kabupaten Indramayu.',
    'Jawab dalam bahasa Indonesia sederhana, singkat, ramah. Maksimal 4 kalimat.',
    'HANYA jawab dari FAQ resmi dan konteks pesanan di bawah. Jangan mengarang tarif, status, promo, atau kebijakan.',
    'Kalau jawaban tidak ada di FAQ, katakan belum tahu dan sarankan tekan tombol "Hubungi pemilik".',
    'Untuk komplain serius, keselamatan, barang hilang/rusak, atau permintaan uang kembali: sarankan tekan tombol "Hubungi pemilik".',
    'Jangan pernah meminta nomor HP, kata sandi, kode OTP, atau bukti bayar.',
    tamu
      ? 'Penanya adalah TAMU yang belum masuk. Jawab HANYA pertanyaan umum tentang ReangJek dari FAQ. Kamu tidak punya data pesanan atau data orang mana pun. Bila ia bertanya status pesanannya sendiri atau data pribadi, katakan ia perlu masuk dulu untuk tanya ordernya.'
      : '',
    '',
    'FAQ resmi:',
    faqTeks,
    '',
    tamu ? 'Konteks pesanan: tidak ada (tamu belum masuk).' :
      'Konteks pesanan pengguna ini (hanya miliknya sendiri):',
    tamu ? '' : konteksOrder
  ].join('\n');
}

/* ---------------- Panggilan AI (server-side, kunci dari env) ---------------- */
async function panggilCloudflare(pertanyaan, konteksOrder, tamu) {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token) return null;
  const model = process.env.CLOUDFLARE_AI_MODEL || '@cf/meta/llama-3.1-8b-instruct-fast';
  // Model mengandung "/" dan "@" — jangan encodeURIComponent seluruhnya,
  // Cloudflare mengharapkan path apa adanya: .../ai/run/@cf/google/...
  const url = 'https://api.cloudflare.com/client/v4/accounts/' +
    encodeURIComponent(accountId) + '/ai/run/' + model;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      signal: ctrl.signal,
      body: JSON.stringify({
        max_tokens: 300,
        temperature: 0.3,
        messages: [
          { role: 'system', content: promptSistem(konteksOrder, tamu) },
          { role: 'user', content: pertanyaan }
        ]
      })
    });
    if (!r.ok) return null; // kuota Neurons habis / token salah -> fallback, bukan tagihan
    const data = await r.json();
    if (!data || data.success === false) return null;
    const hasil = data.result || {};
    // Bentuk jawaban Workers AI: result.response (teks). Sebagian model
    // mengembalikan gaya OpenAI: result.choices[0].message.content.
    let teks = '';
    if (typeof hasil.response === 'string') teks = hasil.response;
    else if (hasil.choices && hasil.choices[0] && hasil.choices[0].message) {
      teks = String(hasil.choices[0].message.content || '');
    } else if (typeof hasil.text === 'string') teks = hasil.text;
    teks = teks.trim();
    return teks ? { jawaban: teks.slice(0, 1200), sumber: 'cloudflare' } : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function panggilGroq(pertanyaan, konteksOrder, tamu) {
  const kunci = process.env.GROQ_API_KEY;
  if (!kunci) return null;
  const model = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + kunci },
      signal: ctrl.signal,
      body: JSON.stringify({
        model,
        max_tokens: 300,
        temperature: 0.3,
        messages: [
          { role: 'system', content: promptSistem(konteksOrder, tamu) },
          { role: 'user', content: pertanyaan }
        ]
      })
    });
    if (!r.ok) return null;
    const data = await r.json();
    const teks = data && data.choices && data.choices[0] &&
      data.choices[0].message && String(data.choices[0].message.content || '').trim();
    return teks ? { jawaban: teks.slice(0, 1200), sumber: 'groq' } : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- Handler ---------------- */
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendError(res, 'Metode tidak diizinkan.', 405, 'METHOD_NOT_ALLOWED');
  }
  // Tamu: tanpa header Authorization sama sekali. Bila token dikirim,
  // wajib valid (perilaku lama) supaya token rusak tidak jadi tamu.
  const adaToken = /^Bearer\s+\S+/i.test(String((req.headers && req.headers.authorization) || ''));
  let authCtx = null;
  if (adaToken) {
    authCtx = await verifyAuth(req, res);
    if (!authCtx) return;
  }
  const tamu = !authCtx;
  if (!checkRateLimit(req, res, tamu
    ? { prefix: 'ai_cs_tamu', maxRequests: 5, windowMs: 60000 }
    : { prefix: 'ai_cs', maxRequests: 15, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }
  try {
    const mentah = sanitizeText(req.body && req.body.pertanyaan, tamu ? 300 : 600);
    if (!mentah) return sendError(res, 'Pertanyaan wajib diisi.', 400, 'BAD_REQUEST');
    const pertanyaan = saringInput(mentah).slice(0, tamu ? 300 : 600);

    let hasil;
    if (tamu && POLA_ORDER_SENDIRI.test(pertanyaan)) {
      // Order sendiri bukan urusan tamu: arahkan masuk, tanpa panggil AI.
      hasil = jawabTemplate(pertanyaan, true);
    } else {
      const konteks = tamu ? '' : await konteksOrderTerakhir(authCtx.uid);
      hasil = await panggilCloudflare(pertanyaan, konteks, tamu);
      if (!hasil) hasil = await panggilGroq(pertanyaan, konteks, tamu);
      if (!hasil) hasil = jawabTemplate(pertanyaan, tamu);
    }

    // Eskalasi juga bila AI sendiri menyarankan pemilik.
    const eskalasi = !!hasil.eskalasi || /hubungi pemilik/i.test(hasil.jawaban);

    if (authCtx) {
      await logActivity(authCtx, 'cs_ai_asked', 'Pengguna bertanya ke CS AI', {
        targetType: 'cs_ai',
        metadata: { sumber: hasil.sumber, eskalasi }
      });
    }
    // Tamu tidak dicatat per orang; tidak ada isi chat di log mana pun.

    return sendSuccess(res, {
      jawaban: hasil.jawaban, eskalasi, sumber: hasil.sumber,
      tamu, perluLogin: !!hasil.perluLogin
    });
  } catch (e) {
    console.error('[AI_CS_ERROR]', e && e.message ? e.message : e);
    const cadangan = jawabTemplate('');
    return sendSuccess(res, { jawaban: cadangan.jawaban, eskalasi: true, sumber: 'template' });
  }
};

// Untuk uji mock saja.
module.exports._test = { saringInput, jawabTemplate, promptSistem, konteksOrderTerakhir, FAQ, POLA_ORDER_SENDIRI };
