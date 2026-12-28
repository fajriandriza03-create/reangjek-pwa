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
    kunci: ['tarif', 'harga', 'ongkir', 'biaya', 'berapa', 'pira'],
    jawab: 'Tarif ReangJek diitung otomatis ning aplikasi sedurunge sampean pesen, dadi total sing metu kuen sing sampean bayar. Tarif dasar lan per kilometere diatur sing duwe ning panel super admin, bisa beda saben layanan (ReangBike, ReangCar, ReangFood, ReangMart, ReangJastip, ReangExpress). Baka totale kerasa belih masuk akal, aja pesen dikit lan hubungi sing duwe liwat tombol "Hubungi sing duwe ReangJek".'
  },
  {
    kunci: ['bayar', 'pembayaran', 'qris', 'tunai', 'transfer', 'cash', 'seabank'],
    jawab: 'Bayare bisa Tunai maring driver, QRIS, atawa transfer SeaBank. Kanggo QRIS, bayar nominal persis sing metu ning aplikasi (ana kode unik ning mburine) lan unggah bukti bayare, waktune 5 menit. Kanggo transfer SeaBank, unggah bukti transaksine dikit, toli dicek lan disetujoni super admin sedurunge pesanan dilanjutaken. Aja ngirim bukti bayar ning chat kene ya.'
  },
  {
    kunci: ['pesan', 'pesen', 'order', 'cara pesen', 'cara pesan', 'panganan', 'makanan'],
    jawab: 'Carane pesen: pilih layanan ning beranda (ReangBike, ReangCar, ReangFood, ReangMart, ReangJastip, atawa ReangExpress), isi titik jemput lan tujuane atawa pilih menu, deleng total tarife, toli pencet tombol pesen. Aplikasi arep nggulati driver, lan status pesanan sampean metu ning aplikasi.'
  },
  {
    kunci: ['batal', 'cancel', 'membatalkan', 'batalna'],
    jawab: 'Pesanan bisa dibatalaken sekang aplikasi selama durung mlaku, karo milih alesan pembatalane. Baka driver wis ning dalan atawa panganan wis digawe, pembatalane bisa kena ketentuan sing duwe. Baka mangu-mangu, hubungi sing duwe liwat tombol "Hubungi sing duwe ReangJek".'
  },
  {
    kunci: ['driver', 'lama', 'menunggu', 'tidak dapat', 'belum dapat', 'durung olih', 'durung dapat'],
    jawab: 'Baka driver durung ketemu, enteni sedelat bae, aplikasine terus nggulati driver sing parek lan lagi online. Pastikaken titik jempute bener lan HP sampean ana sinyale. Baka kesuwen, sampean bisa batalaken lan coba maning, atawa hubungi sing duwe.'
  },
  {
    kunci: ['status', 'pesanan saya', 'order saya', 'sampai mana', 'wis tekan endi', 'pesanan reang'],
    jawab: 'Status pesanan terakhir sampean ana ning konteks akun sampean. Baka durung ana pesanan, gawe pesanan dikit sekang beranda. Statuse ganti otomatis: nggulati driver, driver maring titik jemput, perjalanan, nganti pragat.'
  },
  {
    kunci: ['mitra', 'daftar driver', 'jadi driver', 'dadi mitra', 'gabung', 'restoran', 'toko', 'jualan'],
    jawab: 'Kanggo dadi mitra driver atawa restoran, daftar liwat menu mitra ning aplikasi, toli enteni verifikasi sing duwe. Dokumen identitas diverifikasi manual karo sing duwe, belih disimpen ning aplikasi. Aja ngirim foto KTP/SIM maring chat endi bae, kejaba dijaluk langsung karo sing duwe.'
  },
  {
    kunci: ['wilayah', 'area', 'indramayu', 'kecamatan', 'jangkauan'],
    jawab: 'ReangJek nglayani Kabupaten Indramayu. Titik sing ning jaba wilayah layanan arep ditolak aplikasi karo keterangan sing jelas.'
  },
  {
    kunci: ['promo', 'diskon', 'kupon', 'voucher', 'saldo', 'poin', 'point'],
    jawab: 'Promo sing lagi mlaku metu ning beranda. Kode promo dilebokaken pas pesen lan potongane diitung server, dadi total akhire tetep sing metu sedurunge sampean konfirmasi. Saldo, poin, lan voucher isih SEGERA, durung bisa dienggo.'
  },
  {
    kunci: ['komplain', 'kecewa', 'marah', 'penipuan', 'ditipu', 'hilang', 'rusak', 'kecelakaan', 'darurat', 'sos'],
    jawab: 'Sepurane pisan bab kedadean kuen. Kanggo keluhan serius, keselamatan, atawa barang ilang/rusak, kien kudu ditangani langsung karo sing duwe. Pencet tombol "Hubungi sing duwe ReangJek" ning ngisor, critakaken nomer pesanan lan kedadeane. Baka ana bahaya langsung, hubungi layanan darurat setempat dikit.',
    eskalasi: true
  }
];

const JAWABAN_UMUM =
  'Halo, reang CS ReangJek. Reang bisa bantu bab tarif, cara pesen, pembayaran Tunai/QRIS/transfer SeaBank, status pesanan, pembatalan, lan pendaftaran mitra. ' +
  'Coba takon nganggo tembung sing gampang, contone "pira tarif motor" atawa "pesanan reang wis tekan endi". ' +
  'Baka pitakon sampean ning jaba kuen, pencet tombol "Hubungi sing duwe ReangJek" supaya dibantu langsung karo sing duwe.';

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

const POLA_ORDER_SENDIRI = /(status|pesanan|order|driver|kurir|paket|makanan) (saya|ku|aku)|pesanan saya|order saya|sampai mana|driver saya|kurir saya|punya saya|pesanan reang|wis tekan endi/i;
const JAWABAN_TAMU_ORDER =
  'Kanggo takon status pesanan sampean dewek, manjing dikit ya supaya CS bisa ndeleng pesanan sampean. ' +
  'Pencet tombol manjing ning halaman kien, toli takon maning. Kanggo pitakon umum bab ReangJek, sampean bisa takon ning kene tanpa manjing.';

function jawabTemplate(pertanyaan, tamu) {
  if (tamu && POLA_ORDER_SENDIRI.test(String(pertanyaan || ''))) {
    return { jawaban: JAWABAN_TAMU_ORDER, eskalasi: false, sumber: 'template', perluLogin: true };
  }
  const q = String(pertanyaan || '').toLowerCase();
  // Pitakon status/driver kudu menang sekang tembung umum kaya "kepriben".
  const urutan = FAQ.slice().sort((a, b) => {
    const skor = f => (f.kunci.includes('durung olih') || f.kunci.includes('wis tekan endi')) ? 0 : 1;
    return skor(a) - skor(b);
  });
  for (const item of urutan) {
    if (item.kunci.some(k => q.includes(k))) {
      return { jawaban: item.jawab, eskalasi: !!item.eskalasi, sumber: 'template' };
    }
  }
  return { jawaban: JAWABAN_UMUM, eskalasi: false, sumber: 'template' };
}

/* ---------------- Konteks order milik sendiri (field aman saja) ---------------- */
const STATUS_ID = {
  waiting_resto: 'ngenteni restoran nampa',
  searching_driver: 'nggulati driver',
  driver_assigned: 'driver wis ketemu',
  driver_arriving: 'driver lagi maring titik jemput',
  in_progress: 'lagi mlaku',
  on_delivery: 'lagi dianter',
  completed: 'pragat',
  cancelled: 'dibatalaken'
};

async function konteksOrderTerakhir(uid) {
  try {
    const snap = await db.collection('orders')
      .where('customerId', '==', uid)
      .limit(20).get();
    if (snap.empty) return 'Pengguna durung duwe pesanan.';
    const docs = snap.docs.map(d => d.data() || {});
    docs.sort((a, b) => {
      const ta = a.createdAt && a.createdAt.toMillis ? a.createdAt.toMillis() : 0;
      const tb = b.createdAt && b.createdAt.toMillis ? b.createdAt.toMillis() : 0;
      return tb - ta;
    });
    const o = docs[0];
    const tanggal = o.createdAt && o.createdAt.toDate
      ? o.createdAt.toDate().toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta' })
      : 'belih dingerteni';
    const total = Number(o.totalAmount || 0);
    return 'Pesanan terakhir pengguna: layanan ' + String(o.serviceType || 'belih dingerteni') +
      ', statuse ' + (STATUS_ID[String(o.status || '')] || String(o.status || 'belih dingerteni')) +
      ', totale Rp' + total.toLocaleString('id-ID') + ', tanggale ' + tanggal + '.';
  } catch (e) {
    return 'Status pesanan pengguna durung bisa diwaca saiki.';
  }
}

function promptSistem(konteksOrder, tamu) {
  const faqTeks = FAQ.map((f, i) => (i + 1) + '. ' + f.jawab).join('\n');
  return [
    'Sampean CS ReangJek, layanan ojek lan antar panganan lokal Kabupaten Indramayu.',
    'BASA WAJIB: wangsulana nganggo basa Jawa Indramayu (Dermayu) sing fasih, bener, lan sopan. Dudu basa Jawa Solo/Yogya, dudu basa Sunda, dudu basa Indonesia sing dicampur asal.',
    'Tembung Dermayu sing bener: reang = saya, sampean = anda (sopan), belih/ora = tidak, manjing = masuk, pragat = selesai, toli = lalu/kemudian, miyang = berangkat, parek = dekat, laka = tidak ada, nggulati = mencari, dhipit = dulu, kepriben = bagaimana, pira = berapa, bae = saja, wis = sudah, durung = belum, arep = akan/mau, ning = di/ke, kanggo = untuk, karo = dengan, baka/ari = kalau, kien = ini, kuen = itu, olih = dapat/boleh, takon = bertanya, kanda = bilang/ngobrol, deleng = lihat, aja = jangan, kudu = harus, aja kelalen = jangan lupa, kesuwun = terima kasih, sepurane = maaf, sedelat = sebentar, kesuwen = terlalu lama, panganan = makanan, pesen = pesan.',
    'Aja nganggo tembung Solo/Yogya kaya "kula", "panjenengan", "mboten", "nggih", "monggo", lan aja nganggo tembung Sunda kaya "punten", "hatur nuhun", "kumaha", "abdi". Aja nganggo "aku/kamu" kanggo awake dewek lan sing takon; enggo "reang" lan "sampean".',
    'Istilah teknis sing wis baku tetep enggo apa anane: QRIS, tarif, driver, online, aplikasi, super admin, lan jeneng layanan ReangBike, ReangCar, ReangFood, ReangMart, ReangJastip, ReangExpress.',
    'Wangsulana cendhak, ramah, paling akeh 4 ukara. Conto wangsulan sing bener: "Tarife diitung otomatis ning aplikasi sedurunge sampean pesen, dadi total sing metu kuen sing sampean bayar." lan "Baka driver durung ketemu, enteni sedelat bae ya, aplikasine lagi nggulati driver sing parek."',
    'SABEN UKARA kudu basa Dermayu, dudu mung tembung siji-loro. Aja nganggo pola basa Indonesia baku kaya "bisa dilakukan", "setelah pesanan dilakukan", "silakan", "harap", "menggunakan", "untuk Anda", "pembayaran dapat", "terima kasih atas". Ganti dadi Dermayu: bisa = bisa, dilakukan = dilakokaken, setelah = sawise/bar, menggunakan = nganggo, untuk = kanggo, dengan = karo, silakan pencet = pencet bae, terima kasih = kesuwun, mohon maaf = sepurane, Anda = sampean, saya = reang, tidak = belih, belum = durung, sudah = wis, akan = arep, di/ke = ning/maring, dari = sekang, atau = atawa, dan = lan, yang = sing, ini = kien, itu = kuen, dulu = dikit, sebentar = sedelat, bagaimana = kepriben, berapa = pira, mau = arep/pengen.',
    'Conto SALAH (aja ditiru): "Bayar ReangBike bisa dilakukan karo QRIS. Setelah pesenan sampean dilakukan, silakan unggah bukti pembayaran." Conto BENER: "Bayar ReangBike bisa nganggo QRIS. Bar pesen, unggah bukti bayare ya, nominale kudu persis sing metu ning aplikasi lan waktune 5 menit."',
    'Conto BENER liyane: "Carane pesen ReangBike: pilih ReangBike ning beranda, isi titik jemput lan tujuane, deleng total tarife, toli pencet tombol pesen. Aplikasine arep nggulati driver sing parek." lan "Sepurane ya, reang durung ngerti wangsulane. Pencet tombol Hubungi sing duwe ning ngisor bae, mengko dibantu langsung karo sing duwe."',
    'Sedurunge ngirim wangsulan, deleng maning saben ukara: baka isih ana tembung Indonesia baku kaya "setelah", "dilakukan", "silakan", "menggunakan", "untuk", "dengan", "anda", "saya", "tidak", "belum", "sudah", ganti dikit dadi tembung Dermayune. Wangsulan pungkasan mung basa Dermayu, laka panjelasan bab basa.',
    'MUNG wangsulana sekang FAQ resmi lan konteks pesanan ning ngisor. Aja ngarang tarif, status, promo, atawa kebijakan.',
    'Baka wangsulane laka ning FAQ, kandakaken durung ngerti lan sarankaken pencet tombol "Hubungi sing duwe ReangJek".',
    'Kanggo komplain serius, keselamatan, barang ilang/rusak, atawa njaluk duit bali: sarankaken pencet tombol "Hubungi sing duwe ReangJek".',
    'Aja pisan-pisan njaluk nomer HP, kata sandi, kode OTP, atawa bukti bayar.',
    'Fitur saldo, poin, lan voucher isih SEGERA; aja kandakaken wis bisa dienggo.',
    tamu
      ? 'Sing takon kuen TAMU sing durung manjing. Wangsulana MUNG pitakon umum bab ReangJek sekang FAQ. Sampean laka data pesanan atawa data wong endi bae. Baka deweke takon status pesanane dewek atawa data pribadi, kandakaken deweke kudu manjing dikit kanggo takon pesanane.'
      : '',
    '',
    'FAQ resmi:',
    faqTeks,
    '',
    tamu ? 'Konteks pesanan: laka (tamu durung manjing).' :
      'Konteks pesanan pengguna kien (mung duweke dewek):',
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
    const eskalasi = !!hasil.eskalasi || /hubungi sing duwe/i.test(hasil.jawaban);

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
