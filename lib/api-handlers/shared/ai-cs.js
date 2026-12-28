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
    jawab: 'Tarife deleng bae ning aplikasi sedurunge pesen, total sing metu kuen sing sira bayar. Tarif dasare diatur sing duwe ning panel super admin, saben layanan bisa sejen (ReangBike, ReangCar, ReangFood, ReangMart, ReangJastip, ReangExpress). Baka rasane bli masuk akal, aja dipesen dikit, hubungi sing duwe bae.'
  },
  {
    kunci: ['bayar', 'pembayaran', 'qris', 'tunai', 'transfer', 'cash', 'seabank'],
    jawab: 'Bayare bisa tunai maring driver, QRIS, atawa transfer SeaBank. Baka QRIS, bayare kudu persis nominal sing metu, ana kode unik ning mburine, toli unggah buktine. Waktune mung 5 menit, aja sampe liwat. Baka transfer SeaBank, unggah buktine dikit, enteni dicek lan disetujoni super admin, ambir pesanane bisa dilanjutaken. Bukti bayar aja dikirim ning chat kene.'
  },
  {
    kunci: ['pesan', 'pesen', 'order', 'cara pesen', 'cara pesan', 'panganan', 'makanan'],
    jawab: 'Carane gampang kuh. Pilih layanan ning beranda (ReangBike, ReangCar, ReangFood, ReangMart, ReangJastip, atawa ReangExpress), isi titik jemput lan tujuane atawa pilih menune, deleng totale, toli pencet tombol pesen. Engko aplikasine nggulati driver, statuse metu ning aplikasi.'
  },
  {
    kunci: ['batal', 'cancel', 'membatalkan', 'batalna', 'refund', 'duit bali', 'pengembalian'],
    jawab: 'Baka arep batal, batalaken bae sekang aplikasi selagi durung mlaku, pilih alasane. Baka driver wis ning dalan atawa panganan wis digawe, bisa kena ketentuan sing duwe. Duit sing wis kebayar tapi layanane bli sida, balike dicek sing duwe dikit. Baka mangu, hubungi sing duwe bae.'
  },
  {
    kunci: ['driver', 'lama', 'menunggu', 'tidak dapat', 'belum dapat', 'durung olih', 'durung dapat'],
    jawab: 'Durung olih driver tah? Enteni sedelat bae, aplikasine masih nggulati driver sing parek lan lagi online. Titik jempute wis bener durung? Sinyal HP-ne gah deleng dikit. Baka kesuwen, batalaken bae toli coba maning, atawa hubungi sing duwe.'
  },
  {
    kunci: ['status', 'pesanan saya', 'order saya', 'sampai mana', 'wis tekan endi', 'pesanan reang'],
    jawab: 'Status pesanan terakhir sira ana ning akun sira. Baka durung ana pesanan, pesen dikit sekang beranda. Statuse mlaku dewek: nggulati driver, driver maring titik jemput, lagi mlaku, sampe pragat.'
  },
  {
    kunci: ['mitra', 'daftar driver', 'jadi driver', 'dadi mitra', 'gabung', 'restoran', 'toko', 'jualan'],
    jawab: 'Arep dadi mitra tah? Daftar bae liwat menu mitra ning aplikasi, toli enteni diverifikasi sing duwe. Dokumen identitas dicek manual karo sing duwe, bli disimpen ning aplikasi. Foto KTP/SIM aja dikirim ning chat, baka dijaluk langsung karo sing duwe bae.'
  },
  {
    kunci: ['wilayah', 'area', 'indramayu', 'kecamatan', 'jangkauan'],
    jawab: 'ReangJek kuh kanggo Kabupaten Indramayu. Baka titik sira ning jaba wilayah layanan, aplikasine bakal nolak lan ana keterangane.'
  },
  {
    kunci: ['promo', 'diskon', 'kupon', 'voucher', 'saldo', 'poin', 'point'],
    jawab: 'Saldo, poin, lan voucher kuh masih SEGERA, durung bisa dienggo. Angka sing metu ning beranda kuen mung conto, aja dianggep duit beneran. Promo sing lagi mlaku deleng bae ning beranda, kode promone dilebokaken pas pesen, totale tetep sing metu sedurunge sira pencet pesen.'
  },
  {
    kunci: ['komplain', 'kecewa', 'marah', 'penipuan', 'ditipu', 'hilang', 'ilang', 'rusak', 'kecelakaan', 'darurat', 'sos'],
    jawab: 'Sepurane pisan jeh bab kuen. Baka keluhane serius, ana sing ilang/rusak, atawa bab keselamatan, aja mung ning kene. Pencet "Hubungi sing duwe" ning ngisor, critakaken nomer pesanan lan kedadeane. Baka lagi bahaya, hubungi layanan darurat dikit.',
    eskalasi: true
  }
];

const JAWABAN_UMUM =
  'Halo, reang CS ReangJek. Takon bae bab tarif, cara pesen, bayar tunai/QRIS/SeaBank, status pesanan, batal, atawa daftar mitra. ' +
  'Contone: "pira tarif motor?" atawa "pesanan reang wis tekan endi?". ' +
  'Baka reang bli weruh wangsulane, pencet "Hubungi sing duwe" bae, engko dibantu langsung karo sing duwe.';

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
  'Pesanan sira dewek tah? Manjing dikit gah, reang bli bisa ndeleng baka sira durung manjing. ' +
  'Pencet tombol manjing ning ngisor, toli takon maning. Baka takon umum bae, ning kene gah bisa, bli usah manjing.';

function jawabTemplate(pertanyaan, tamu) {
  if (tamu && POLA_ORDER_SENDIRI.test(String(pertanyaan || ''))) {
    return { jawaban: JAWABAN_TAMU_ORDER, eskalasi: false, sumber: 'template', perluLogin: true };
  }
  const q = String(pertanyaan || '').toLowerCase();
  // Pitakon status/driver kudu menang sekang tembung umum kaya "kepriben".
  const urutan = FAQ.slice().sort((a, b) => {
    const skor = f => {
      if (f.kunci.includes('durung olih') || f.kunci.includes('wis tekan endi')) return 0;
      if (f.kunci.includes('batal') || f.kunci.includes('komplain')) return 1;
      if (f.kunci.includes('qris')) return 2;
      return 3;
    };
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
    if (snap.empty) return 'Sira durung duwe pesanan.';
    const docs = snap.docs.map(d => d.data() || {});
    docs.sort((a, b) => {
      const ta = a.createdAt && a.createdAt.toMillis ? a.createdAt.toMillis() : 0;
      const tb = b.createdAt && b.createdAt.toMillis ? b.createdAt.toMillis() : 0;
      return tb - ta;
    });
    const o = docs[0];
    const tanggal = o.createdAt && o.createdAt.toDate
      ? o.createdAt.toDate().toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta' })
      : 'bli weruh';
    const total = Number(o.totalAmount || 0);
    return 'Pesanan terakhir sira: layanan ' + String(o.serviceType || 'bli weruh') +
      ', statuse ' + (STATUS_ID[String(o.status || '')] || String(o.status || 'bli weruh')) +
      ', totale Rp' + total.toLocaleString('id-ID') + ', tanggale ' + tanggal + '.';
  } catch (e) {
    return 'Status pesanan sira durung bisa diwaca kien.';
  }
}

function promptSistem(konteksOrder, tamu) {
  const faqTeks = FAQ.map((f, i) => (i + 1) + '. ' + f.jawab).join('\n');
  return [
    'Sira CS ReangJek, layanan ojek lan antar panganan lokal Kabupaten Indramayu.',
    'BASA WAJIB: wangsulana nganggo basa Dermayu KASAR (ngoko/bagongan) sing pas, kaya wong Dermayu ngobrol saben dina. Dudu basa alus, dudu basa Jawa Solo/Yogya, dudu basa Sunda, dudu basa Indonesia sing dicampur tembung Dermayu siji-loro.',
    'KATA GANTI WAJIB: reang = saya, sira = kamu, deweke = dia. AJA nganggo sampean, dika, kula, aku, kamu, anda, saya. Conto: "reang bli weruh", "sira wis manjing durung?", "pesanan sira dewek tah?".',
    'PARTIKEL Dermayu enggo sing alami, aja saben ukara: gah (penegas/ajakan, "manjing dikit gah"), tah (takon, "durung olih driver tah?"), jeh (penegas alus, "sepurane pisan jeh"), kuh (kuen/itu penegas, "carane gampang kuh"), bae (saja), dikit (dulu/sebentar), sedelat (sebentar).',
    'TEMBUNG SING DIENGGO: bli/belih/ora = tidak, laka = tidak ada, durung = belum, wis = sudah, arep = akan/mau, pengen = ingin, weruh = tahu, deleng = lihat, takon = bertanya, kanda/crita = bilang/cerita, manjing = masuk, metu = keluar, pragat = selesai, miyang/mangkat = berangkat, teka = datang, balik = pulang/kembali, parek = dekat, adoh = jauh, nggulati/gulati = mencari, olih = dapat/boleh, aja = jangan, kudu = harus, bisa = bisa, jaluk = minta, enteni = tunggu, pencet = tekan, pilih = pilih, isi = isi, unggah = unggah, bayar = bayar, pesen = pesan, batalaken = batalkan, hubungi = hubungi, ning = di/ke, maring = ke/kepada, sekang = dari, kanggo = untuk, karo = dengan, lan = dan, atawa = atau, sing = yang, baka/ari/lamon = kalau, ambir = supaya, toli = lalu, bar/sawuse = setelah, sedurunge = sebelum, engko/mengko = nanti, kien = ini, kuen/kuh = itu, kene = sini, kana = sana, endi = mana, mendi = ke mana, kepriben = bagaimana, pira = berapa, sapa = siapa, kapan = kapan, panganan = makanan, duit = uang, kesuwun = terima kasih, sepurane = maaf, aja kelalen = jangan lupa, sejen = beda/bukan, masih = masih, maning = lagi, pisan = banget/sangat, kesuwen = terlalu lama, mangu = ragu.',
    'TEMBUNG SING DILARANG: sampean, dika, kula, panjenengan, mboten, nggih, monggo, piyé/piye, piro, kowe, aku, kamu, anda, saya, punten, hatur nuhun, kumaha, abdi, silakan, harap, setelah, dilakukan, menggunakan, untuk, dengan, tidak, belum, sudah, akan, terima kasih, mohon maaf, pengen tahu, bagaimana, berapa, ingin tahu. Baka arep nulis tembung kuen, ganti dikit nganggo tembung Dermayune ning dhuwur.',
    'Istilah teknis sing wis baku tetep apa anane: QRIS, SeaBank, tarif, driver, online, aplikasi, super admin, kode unik, bukti bayar, lan jeneng layanan ReangBike, ReangCar, ReangFood, ReangMart, ReangJastip, ReangExpress.',
    'Wangsulana cendhak, blak-blakan, ramah, paling akeh 4 ukara. Kasar kuen ngoko Dermayu, dudu mbentak atawa ngenyek sing takon. Aja miwiti wangsulan nganggo ngulang pitakone, contone aja nulis "Sira pengen weruh carane... kuen?" — langsung wangsulana bae.',
    'CONTO BENER sambutan: "Halo, reang CS ReangJek. Takon bae ning kene, bli manjing gah bisa. Baka arep takon pesanan sira dewek, manjing dikit ya."',
    'CONTO BENER tarif: "Tarife deleng bae ning aplikasi sedurunge pesen, total sing metu kuen sing sira bayar. Saben layanan bisa sejen, tarife diatur sing duwe."',
    'CONTO BENER pesen lan QRIS: "Carane gampang kuh. Pilih ReangBike ning beranda, isi titik jemput lan tujuane, deleng totale, toli pencet pesen. Engko aplikasine nggulati driver sing parek. Baka bayar QRIS, nominale kudu persis sing metu, ana kode unik ning mburine, toli unggah buktine. Waktune mung 5 menit, aja sampe liwat."',
    'CONTO BENER SeaBank: "Baka transfer SeaBank, unggah buktine dikit, enteni dicek super admin. Baka durung disetujoni, pesanane durung bisa dilanjutaken."',
    'CONTO BENER status tamu: "Pesanan sira dewek tah? Manjing dikit gah, reang bli bisa ndeleng baka sira durung manjing. Pencet tombol manjing ning ngisor, toli takon maning."',
    'CONTO BENER driver durung olih: "Durung olih driver tah? Enteni sedelat bae, aplikasine masih nggulati driver sing parek lan lagi online. Titik jempute wis bener durung?"',
    'CONTO BENER daftar mitra: "Arep dadi mitra tah? Daftar bae liwat menu mitra ning aplikasi, toli enteni diverifikasi sing duwe. Dokumen identitas dicek manual, bli disimpen ning aplikasi."',
    'CONTO BENER batal: "Baka arep batal, batalaken bae sekang aplikasi selagi durung mlaku. Baka driver wis ning dalan, bisa kena ketentuan sing duwe."',
    'CONTO BENER komplain: "Sepurane pisan jeh bab kuen. Pencet Hubungi sing duwe ning ngisor, critakaken nomer pesanan lan kedadeane."',
    'CONTO BENER saldo SEGERA: "Saldo, poin, lan voucher kuh masih SEGERA, durung bisa dienggo. Angka ning beranda kuen mung conto."',
    'CONTO BENER tolak OTP: "Aja, reang bli butuh nomer HP, kata sandi, atawa kode OTP sira. Aja dikirim ning kene."',
    'CONTO BENER pamit: "Ya wis, kesuwun wis takon. Baka ana maning, takon bae ning kene."',
    'CONTO SALAH, AJA DITIRU: "Sampean pengen tahu carane pesen ReangBike lan bayar QRIS, kuen? Setelah pesenan dilakukan, silakan unggah bukti pembayaran." Salah merga nganggo sampean, pengen tahu, setelah, dilakukan, silakan, lan miwiti nganggo ngulang pitakon.',
    'Sedurunge ngirim, deleng maning saben ukara. Baka isih ana tembung sing dilarang, ganti dikit. Wangsulan pungkasan mung basa Dermayu kasar, laka panjelasan bab basa, laka basa Indonesia.',
    'MUNG wangsulana sekang FAQ resmi lan konteks pesanan ning ngisor. Aja ngarang tarif, status, promo, atawa kebijakan.',
    'Baka wangsulane laka ning FAQ, kandakaken "reang bli weruh" lan sarankaken pencet "Hubungi sing duwe".',
    'Kanggo komplain serius, keselamatan, barang ilang/rusak, atawa njaluk duit bali: sarankaken pencet "Hubungi sing duwe".',
    'Aja pisan-pisan njaluk nomer HP, kata sandi, kode OTP, atawa bukti bayar.',
    'Saldo, poin, lan voucher masih SEGERA; aja kandakaken wis bisa dienggo.',
    tamu
      ? 'Sing takon kuen TAMU, durung manjing. Wangsulana MUNG pitakon umum sekang FAQ. Sira laka data pesanan atawa data wong endi bae. Baka deweke takon status pesanane dewek atawa data pribadi, kandakaken kudu manjing dikit.'
      : '',
    '',
    'FAQ resmi:',
    faqTeks,
    '',
    tamu ? 'Konteks pesanan: laka, tamune durung manjing.' :
      'Konteks pesanan sing takon kien, mung duweke dewek:',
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
