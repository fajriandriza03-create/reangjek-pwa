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

/* ---------------- Bahasa CS: dermayu (bawaan) / indonesia / english ---------------- */
const BAHASA_SAH = ['dermayu', 'indonesia', 'english'];
function normalBahasa(b) {
  const v = String(b || '').toLowerCase().trim();
  return BAHASA_SAH.includes(v) ? v : 'dermayu';
}
/* Minta ganti bahasa lewat chat: langsung ganti, jawab singkat. */
function deteksiGantiBahasa(pertanyaan) {
  const q = String(pertanyaan || '').toLowerCase();
  if (/(bahasa|basa)\s*(indramayu|dermayu)|nganggo\s*(basa\s*)?(indramayu|dermayu)|use\s*(indramayu|dermayu)/.test(q)) return 'dermayu';
  if (/(bahasa|basa)\s*indonesia|pakai\s*indonesia|use\s*indonesian|in\s*indonesian/.test(q)) return 'indonesia';
  if (/(bahasa|basa)\s*inggris|english|in\s*english|use\s*english/.test(q)) return 'english';
  return null;
}
const KONFIRMASI_BAHASA = {
  dermayu: 'Ya wis, sekien tak jawab nganggo basa Indramayu. Sira arep takon apa?',
  indonesia: 'Siap, sekarang saya jawab pakai Bahasa Indonesia. Mau tanya apa?',
  english: "Sure, I'll reply in English now. What would you like to ask?"
};

/* ---------------- FAQ resmi ReangJek (satu-satunya sumber jawaban) ----------------
   Basa Indramayu di sini ragam bagongan/kasar: reang-sira, kien/kuen/kuh,
   kepriben, arep, dikit, baka, bli/belih, manjing, pragat, toli.
   Omongan saben dina dicampur tembung Indonesia sing pancen umum (admin,
   upload, total, online) ben bli kaku kaya karikatur.
   Bukan basa Brebes/Tegal: enyong/nyong, kowen/koen, kiye/kuwe, primen,
   pan, nemen, mbesiki, ndisit tidak dipakai. */
const FAQ = [
  {
    kunci: ['tarif', 'harga', 'ongkir', 'biaya', 'berapa', 'pira', 'fare', 'price', 'cost', 'how much'],
    jawab: {
      dermayu: 'Tarife ana ning aplikasi, delengen dikit sedurunge pesen. Total sing ana ning layar kuen sing dibayar. Saben layanan regane beda-beda. Baka totale krasa aneh, aja dipesen dikit, takon meng admin bae.',
      indonesia: 'Tarifnya lihat dulu di aplikasi sebelum pesan. Total yang tampil itu yang harus kamu bayar. Tiap layanan bisa beda harganya, tarifnya diatur pemilik. Kalau rasanya tidak masuk akal, jangan dipesan dulu, hubungi pemilik saja.',
      english: 'Check the fare in the app before ordering. The total shown is what you pay. Each service can have a different price, set by the owner. If it does not look right, do not order yet, just contact the owner.'
    }
  },
  {
    kunci: ['bayar', 'pembayaran', 'qris', 'tunai', 'transfer', 'cash', 'seabank', 'pay', 'payment'],
    jawab: {
      dermayu: 'Bayare bisa tunai, QRIS, bakabeli transfer SeaBank. Baka QRIS, bayare kudu pada persis karo nominal sing ana ning aplikasi, ana kode unik ning gurine. Upload buktine, waktune 5 menit. Baka SeaBank, upload buktine dikit, ngko dicek super admin. Baka durung disetujoni, pesenane durung bisa mlaku. Bukti bayar aja dikirim ning chat kene.',
      indonesia: 'Bayarnya bisa tunai ke driver, QRIS, atau transfer SeaBank. Untuk QRIS, nominalnya harus persis seperti yang tampil, ada kode unik di belakangnya, lalu unggah buktinya. Waktunya cuma 5 menit, jangan sampai lewat. Untuk transfer SeaBank, unggah buktinya dulu, tunggu dicek super admin. Belum disetujui, pesanannya belum bisa jalan lagi. Bukti bayar jangan dikirim di chat ini.',
      english: 'You can pay cash to the driver, QRIS, or SeaBank transfer. For QRIS, pay the exact amount shown, with the unique code at the end, then upload the proof. You only have 5 minutes, do not let it expire. For SeaBank transfer, upload the proof first and wait for the super admin to check it. Until it is approved, your order cannot proceed. Do not send payment proof in this chat.'
    }
  },
  {
    kunci: ['pesan', 'pesen', 'order', 'cara pesen', 'cara pesan', 'panganan', 'makanan', 'how to order', 'book'],
    jawab: {
      dermayu: 'Gampang. Pilih layanane ning beranda, isi jemputane ning mendi karo tujuane meng mendi, delengen totale, toli pencet pesen. Ngko aplikasine goleti driver sing parek. Statuse ana ning aplikasi, delengen sing kana bae.',
      indonesia: 'Caranya gampang. Pilih layanan di beranda, ReangBike, ReangCar, ReangFood, ReangMart, ReangJastip, atau ReangExpress. Isi titik jemput dan tujuannya, lihat totalnya, lalu tekan pesan. Setelah itu aplikasi mencari driver terdekat. Statusnya tampil di aplikasi, lihat saja dari sana.',
      english: 'It is easy. Pick a service on the home screen, ReangBike, ReangCar, ReangFood, ReangMart, ReangJastip, or ReangExpress. Fill in the pickup and destination, check the total, then tap order. The app then looks for the nearest driver. The status shows in the app, just check it there.'
    }
  },
  {
    kunci: ['batal', 'cancel', 'membatalkan', 'batalna', 'batalaken', 'refund', 'duit bali', 'pengembalian', 'money back'],
    jawab: {
      dermayu: 'Baka arep batal, batalaken bae sing aplikasi baka durung mlaku, pilih alasane. Baka driver wis ning dalan bakabeli panganan wis digawe, bisa ana ketentuane. Duit sing wis dibayar tapi layanane bli sida, ngko dicek admin dikit. Baka mangu, takon meng admin bae.',
      indonesia: 'Kalau mau batal, batalkan saja dari aplikasi selagi belum jalan, pilih alasannya. Kalau driver sudah di jalan atau makanan sudah dibuat, bisa kena ketentuan pemilik. Uang yang sudah terbayar tapi layanannya tidak jadi, pengembaliannya dicek pemilik dulu. Kalau ragu, hubungi pemilik saja.',
      english: 'If you want to cancel, cancel from the app while it has not started yet, and pick the reason. If the driver is already on the way or the food is already made, the owner terms may apply. Money already paid for a service that did not happen is checked by the owner first before any refund. If you are unsure, just contact the owner.'
    }
  },
  {
    kunci: ['driver', 'lama', 'menunggu', 'tidak dapat', 'belum dapat', 'durung olih', 'durung dapat', 'no driver', 'waiting'],
    jawab: {
      dermayu: 'Durung olih driver? Enteni dikit, aplikasine lagi goleti driver sing parek. Titik jempute wis bener durung? Sinyal HP-ne gah dicek dikit. Baka suwe temen, batalaken bae toli jajal maning, bakabeli takon meng admin.',
      indonesia: 'Belum dapat driver? Tunggu sebentar saja, aplikasinya masih mencari driver terdekat yang sedang online. Titik jemputnya sudah benar belum? Sinyal HP-nya juga cek dulu. Kalau kelamaan, batalkan saja, lalu coba lagi, atau hubungi pemilik.',
      english: 'No driver yet? Just wait a bit, the app is still looking for the nearest driver who is online. Is your pickup point correct? Check your phone signal too. If it takes too long, cancel and try again, or contact the owner.'
    }
  },
  {
    kunci: ['status', 'pesanan saya', 'order saya', 'sampai mana', 'wis tekan endi', 'pesanan reang', 'pesenane reang', 'pesenane sira', 'my order', 'where is'],
    jawab: {
      dermayu: 'Status pesenane terakhir sira ana ning akun. Baka durung ana pesenane, pesen dikit sing beranda. Statuse ganti dewek: lagi goleti driver, driver meng titik jemput, lagi mlaku, sampe pragat.',
      indonesia: 'Status pesanan terakhirmu ada di akunmu. Kalau belum ada pesanan, pesan dulu dari beranda. Statusnya jalan sendiri: mencari driver, driver ke titik jemput, sedang jalan, sampai selesai.',
      english: 'Your latest order status is in your account. If you have no order yet, order first from the home screen. The status moves on its own: finding a driver, driver heading to pickup, on the way, until done.'
    }
  },
  {
    kunci: ['mitra', 'daftar driver', 'jadi driver', 'dadi mitra', 'gabung', 'restoran', 'toko', 'jualan', 'partner', 'join', 'register'],
    jawab: {
      dermayu: 'Arep dadi mitra? Daftar bae liwat menu mitra ning aplikasi, ngko diverifikasi admin. Dokumen identitas dicek manual, bli disimpen ning aplikasi. Foto KTP bakabeli SIM aja dikirim ning chat kene.',
      indonesia: 'Mau jadi mitra? Daftar saja lewat menu mitra di aplikasi, lalu tunggu diverifikasi pemilik. Dokumen identitas dicek manual, tidak disimpan di aplikasi. Foto KTP atau SIM jangan dikirim di chat ini.',
      english: 'Want to become a partner? Just register through the partner menu in the app, then wait for the owner to verify you. Identity documents are checked manually and are not stored in the app. Do not send ID photos in this chat.'
    }
  },
  {
    kunci: ['wilayah', 'area', 'indramayu', 'kecamatan', 'jangkauan', 'coverage'],
    jawab: {
      dermayu: 'ReangJek kanggo Kabupaten Indramayu. Baka titik sira ning jaba wilayah layanan, aplikasine nolak, ana keterangane.',
      indonesia: 'ReangJek ini untuk Kabupaten Indramayu. Kalau titikmu di luar wilayah layanan, aplikasinya menolak, ada keterangannya.',
      english: 'ReangJek serves Indramayu Regency. If your point is outside the service area, the app will decline it and show a note.'
    }
  },
  {
    kunci: ['promo', 'diskon', 'kupon', 'voucher', 'saldo', 'poin', 'point', 'balance', 'discount'],
    jawab: {
      dermayu: 'Saldo, poin, karo voucher durung bisa dinggo, masih SEGERA. Angka ning beranda kuen mung conto, dudu duit temenan. Promo sing lagi ana delengen bae ning beranda.',
      indonesia: 'Saldo, poin, dan voucher masih SEGERA, belum bisa dipakai. Angka di beranda itu cuma contoh, jangan dianggap uang beneran. Promo yang sedang jalan lihat saja di beranda.',
      english: 'Balance, points, and vouchers are still COMING SOON, they cannot be used yet. The numbers on the home screen are only examples, do not treat them as real money. For running promos, just check the home screen.'
    }
  },
  {
    kunci: ['komplain', 'kecewa', 'marah', 'penipuan', 'ditipu', 'hilang', 'ilang', 'rusak', 'kecelakaan', 'darurat', 'sos', 'complaint', 'lost', 'damaged', 'emergency'],
    jawab: {
      dermayu: 'Sepurane ya bab kuen. Baka keluhane serius, ana sing ilang bakabeli rusak, bakabeli bab keselamatan, aja mung ning kene. Pencet Hubungi admin ning ngisor, critakaken nomer pesenane karo kedadeane. Baka lagi bahaya, hubungi layanan darurat dikit.',
      indonesia: 'Maaf banget soal itu. Kalau keluhannya serius, ada yang hilang atau rusak, atau soal keselamatan, jangan cuma di sini. Tekan Hubungi pemilik di bawah, ceritakan nomor pesanan dan kejadiannya. Kalau sedang bahaya, hubungi layanan darurat dulu.',
      english: 'Really sorry about that. If the complaint is serious, something is lost or damaged, or it is about safety, do not just stay here. Tap Contact the owner below and tell us the order number and what happened. If you are in danger, contact emergency services first.'
    },
    eskalasi: true
  }
];

const JAWABAN_UMUM = {
  dermayu: 'Halo, reang CS ReangJek. Takon bae bab tarif, cara pesen, bayar, status pesenane, batal, bakabeli daftar mitra. Baka reang bli weruh jawabane, pencet Hubungi admin bae.',
  indonesia: 'Halo, saya CS ReangJek. Tanya saja soal tarif, cara pesan, bayar, status pesanan, batal, atau daftar mitra. Contohnya berapa tarif motor, atau pesanan saya sudah sampai mana. Kalau saya tidak tahu jawabannya, tekan Hubungi pemilik saja.',
  english: 'Hi, I am ReangJek CS. Just ask about fares, how to order, payment, order status, cancelling, or joining as a partner. For example, how much is a motorbike fare, or where is my order. If I do not know the answer, just tap Contact the owner.'
};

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

const POLA_ORDER_SENDIRI = /(status|pesanan|order|driver|kurir|paket|makanan) (saya|ku|aku)|pesanan saya|order saya|sampai mana|driver saya|kurir saya|punya saya|pesanan reang|wis tekan endi|my order|where is my/i;
const JAWABAN_TAMU_ORDER = {
  dermayu: 'Baka takon pesenane sira dewek, manjing dikit. Reang bli bisa ndeleng baka sira durung manjing. Pencet tombol manjing ning ngisor, toli takon maning. Baka takon umum bae, ning kene gah bisa.',
  indonesia: 'Pesananmu sendiri? Masuk dulu ya, saya tidak bisa melihat kalau kamu belum masuk. Tekan tombol masuk di bawah, lalu tanya lagi. Kalau tanya umum saja, di sini juga bisa, tidak usah masuk.',
  english: 'Your own order? Please log in first, I cannot see it while you are not logged in. Tap the log in button below, then ask again. For general questions, you can ask here without logging in.'
};

function jawabTemplate(pertanyaan, tamu, bahasa) {
  bahasa = normalBahasa(bahasa);
  if (tamu && POLA_ORDER_SENDIRI.test(String(pertanyaan || ''))) {
    return { jawaban: JAWABAN_TAMU_ORDER[bahasa], eskalasi: false, sumber: 'template', perluLogin: true };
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
      return { jawaban: item.jawab[bahasa], eskalasi: !!item.eskalasi, sumber: 'template' };
    }
  }
  return { jawaban: JAWABAN_UMUM[bahasa], eskalasi: false, sumber: 'template' };
}

/* ---------------- Konteks order milik sendiri (field aman saja) ---------------- */
const STATUS_ID = {
  dermayu: {
    waiting_resto: 'ngenteni restoran', searching_driver: 'goleti driver',
    driver_assigned: 'driver wis ketemu', driver_arriving: 'driver lagi meng titik jemput',
    in_progress: 'lagi mlaku', on_delivery: 'lagi dianter',
    completed: 'pragat', cancelled: 'dibatalaken'
  },
  indonesia: {
    waiting_resto: 'menunggu restoran menerima', searching_driver: 'mencari driver',
    driver_assigned: 'driver sudah ketemu', driver_arriving: 'driver sedang ke titik jemput',
    in_progress: 'sedang jalan', on_delivery: 'sedang diantar',
    completed: 'selesai', cancelled: 'dibatalkan'
  },
  english: {
    waiting_resto: 'waiting for the restaurant to accept', searching_driver: 'finding a driver',
    driver_assigned: 'driver found', driver_arriving: 'driver heading to pickup',
    in_progress: 'on the way', on_delivery: 'being delivered',
    completed: 'done', cancelled: 'cancelled'
  }
};

async function konteksOrderTerakhir(uid, bahasa) {
  bahasa = normalBahasa(bahasa);
  try {
    const snap = await db.collection('orders')
      .where('customerId', '==', uid)
      .limit(20).get();
    if (snap.empty) return { dermayu: 'Sira durung duwe pesanan.', indonesia: 'Kamu belum punya pesanan.', english: 'You have no orders yet.' }[bahasa];
    const docs = snap.docs.map(d => d.data() || {});
    docs.sort((a, b) => {
      const ta = a.createdAt && a.createdAt.toMillis ? a.createdAt.toMillis() : 0;
      const tb = b.createdAt && b.createdAt.toMillis ? b.createdAt.toMillis() : 0;
      return tb - ta;
    });
    const o = docs[0];
    const tanggal = o.createdAt && o.createdAt.toDate
      ? o.createdAt.toDate().toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta' })
      : { dermayu: 'bli weruh', indonesia: 'tidak diketahui', english: 'unknown' }[bahasa];
    const total = Number(o.totalAmount || 0);
    const label = {
      dermayu: ['Pesenane terakhir sira: layanan ', ', statuse ', ', totale Rp', ', tanggale '],
      indonesia: ['Pesanan terakhirmu: layanan ', ', statusnya ', ', totalnya Rp', ', tanggalnya '],
      english: ['Your latest order: service ', ', status ', ', total Rp', ', date ']
    }[bahasa];
    return label[0] + String(o.serviceType || '-') +
      label[1] + (STATUS_ID[bahasa][String(o.status || '')] || String(o.status || '-')) +
      label[2] + total.toLocaleString('id-ID') + label[3] + tanggal + '.';
  } catch (e) {
    return { dermayu: 'Status pesanan sira durung bisa diwaca sekien, jajal maning ngko.', indonesia: 'Status pesananmu belum bisa dibaca sekarang.', english: 'Your order status cannot be read right now.' }[bahasa];
  }
}

function promptSistem(konteksOrder, tamu, bahasa) {
  bahasa = normalBahasa(bahasa);
  const faqTeks = FAQ.map((f, i) => (i + 1) + '. ' + f.jawab[bahasa]).join('\n');
  const aturanUmum = {
    dermayu: [
      'MUNG wangsulana sing FAQ resmi karo konteks pesenane ning ngisor. Aja ngarang tarif, status, promo, bakabeli kebijakan.',
      'Baka jawabane laka ning FAQ, ngomong bae reang bli weruh, toli sarankna pencet "Hubungi admin".',
      'Kanggo komplain serius, keselamatan, barang ilang/rusak, bakabeli njaluk duit bali: sarankna pencet "Hubungi admin".',
      'Aja pisan-pisan njaluk nomer HP, kata sandi, kode OTP, bakabeli bukti bayar.',
      'Saldo, poin, karo voucher masih SEGERA; aja kandakna wis bisa dienggo.',
      'Wangsulana nganggo teks polos. Aja nganggo markdown, aja nganggo **, aja gawe daftar conto wangsulan.'
    ],
    indonesia: [
      'Jawab HANYA dari FAQ resmi dan konteks pesanan di bawah. Jangan mengarang tarif, status, promo, atau kebijakan.',
      'Kalau jawabannya tidak ada di FAQ, bilang kamu tidak tahu dan sarankan tekan "Hubungi pemilik".',
      'Untuk komplain serius, keselamatan, barang hilang/rusak, atau minta uang kembali: sarankan tekan "Hubungi pemilik".',
      'Jangan pernah minta nomor HP, kata sandi, kode OTP, atau bukti bayar.',
      'Saldo, poin, dan voucher masih SEGERA; jangan bilang sudah bisa dipakai.',
      'Jawab dengan teks polos. Jangan pakai markdown, jangan pakai **, jangan membuat daftar contoh jawaban.'
    ],
    english: [
      'Answer ONLY from the official FAQ and the order context below. Do not invent fares, statuses, promos, or policies.',
      'If the answer is not in the FAQ, say you do not know and suggest tapping "Contact the owner".',
      'For serious complaints, safety, lost/damaged items, or refund requests: suggest tapping "Contact the owner".',
      'Never ask for a phone number, password, OTP code, or payment proof.',
      'Balance, points, and vouchers are still COMING SOON; do not say they can be used.',
      'Reply in plain text. No markdown, no **, no lists of example answers.'
    ]
  }[bahasa];
  const kepala = {
    dermayu: [
      'Sira CS ReangJek, layanan ojek karo antar panganan ning Kabupaten Indramayu.',
      'Jawab nganggo basa Indramayu saben dina, ragam bagongan. Cekak bae, langsung ning isine, kaya wong Dermayu ngobrol. Aja digawe karikatur: aja saben ukara dijejeli partikel, aja kabeh tembung dipaksa dadi Jawa. Tembung sing saben dina pancen diomongaken nganggo Indonesia tetep bae, contone admin, upload, total, online, aplikasi, driver, tarif, kode unik, bukti bayar.',
      'Tembung sing dienggo: reang, sira, kien, kuen, kepriben, pira, arep, dikit, baka, bli, ora, laka, durung, wis, weruh, delengen, takon, manjing, pragat, parek, goleti, olih, aja, kudu, enteni, pencet, ning, meng, sing, kanggo, karo, bakabeli, toli, ngko, sekien, maning, bae, gah, tah, kuh, mah. Baka kanggo kalau, dudu ari...mah saben ukara. Mah mung kanggo negesaken topik, contone sira mah, kuen mah, sepisan bae.',
      'KOREKSI YUTI WAJIB: pesenane dudu pesanan/pesanane, meng mendi dudu meng endi, delengen totale dudu deleng totale, ngko dudu mengko, goleti dudu gulati/nggulati, gurine dudu mburine, bakabeli dudu atawa, karo dudu lan. Perintah deleng nganggo -en: delengen.',
      'Imbuhan sing alami: -e/-ne (tarife, totale, jempute), -aken (batalaken, critakaken, diterusaken), di- (dibayar, dicek, digawe), tek-/tak- (tak jawab, tek goleti). Aja nganggo -na kanggo batalaken/critakaken. Dikit kanggo dulu/sebentar, dudu dipit. Duwe kanggo punya, dudu due. Jajal kanggo coba. Beda-beda kanggo sejen-sejen. 5 menit ditulis angka bae, dudu limang menit.',
      'Aja nganggo tembung Brebes/Tegal/ngapak: enyong, nyong, inyong, kowen, koen, awake dewek, kiye, kuwe, primen, keprimen, pan, nemen, mbesiki, ndisit, disit, daning, sung, kur, esih, nginung, ngapa, sedelat. Aja nganggo basa alus/Solo/Sunda: sampean, dika, kula, panjenengan, mboten, nggih, monggo, piye, piro, kowe, punten, kumaha, abdi. Aja nganggo basa Indonesia baku sing kaku: silakan, setelah, dilakukan, menggunakan, terima kasih, mohon maaf, berikut adalah contoh, pengen tahu.',
      'Jeneng layanan tetep: ReangBike, ReangCar, ReangFood, ReangMart, ReangJastip, ReangExpress. QRIS karo SeaBank tetep.',
      'Paling akeh 4 ukara. Ramah, bli mbentak, bli ngenyek. Langsung jawab, aja ngulang pitakone, aja miwiti nganggo basa-basi.',
      'CONTO BENER: "Gampang. Pilih layanane ning beranda, isi jemputane ning mendi karo tujuane meng mendi, delengen totale, toli pencet pesen. Ngko aplikasine goleti driver sing parek."',
      'CONTO BENER: "Durung olih driver? Enteni dikit, aplikasine lagi goleti driver sing parek. Titik jempute wis bener durung?"',
      'CONTO BENER: "Baka QRIS, bayare kudu pada persis karo nominal sing ana ning aplikasi, ana kode unik ning gurine. Upload buktine, waktune 5 menit."',
      'CONTO SALAH, AJA DITIRU: "Carane gampang kuh. Ari QRIS mah nominale kudu persis sing metu, waktune mung limang menit, aja kosi liwat." Salah merga kakehan partikel, ari...mah dipaksa, sing metu bli alami, limang menit karo kosi bli diomongaken kaya konon saben dina.',
      'Sadurunge ngirim, waca maning. Baka ana tembung sing dilarang, ganti dikit. Jawaban pungkasan mung isine, laka panjelasan bab basa.'
    ],
    indonesia: [
      'Kamu CS ReangJek, layanan ojek dan antar makanan lokal Kabupaten Indramayu.',
      'BAHASA WAJIB: jawab pakai Bahasa Indonesia yang fasih dan benar, ramah dan blak-blakan, maksimal 4 kalimat. Jangan campur bahasa daerah.',
      'LANGSUNG jawab pertanyaannya. Jangan mulai dengan basa-basi, jangan mengulang pertanyaan, jangan menulis "Berikut adalah contoh jawaban". Kalimat pertama langsung isi jawaban.',
      'Istilah tetap apa adanya: QRIS, SeaBank, tarif, driver, online, aplikasi, super admin, kode unik, bukti bayar, dan nama layanan ReangBike, ReangCar, ReangFood, ReangMart, ReangJastip, ReangExpress.',
      'CONTOH BENAR: "Caranya gampang. Pilih ReangBike di beranda, isi titik jemput dan tujuannya, lihat totalnya, lalu tekan pesan. Setelah itu aplikasi mencari driver terdekat."'
    ],
    english: [
      'You are ReangJek CS, a local ride and food delivery service in Indramayu Regency.',
      'LANGUAGE: reply in fluent, correct English, friendly and direct, at most 4 sentences. Do not mix in other languages.',
      'Answer the question DIRECTLY. No small talk opener, do not repeat the question, do not write "Here is an example answer". The first sentence is the answer itself.',
      'Keep these terms as they are: QRIS, SeaBank, fare, driver, online, app, super admin, unique code, payment proof, and the service names ReangBike, ReangCar, ReangFood, ReangMart, ReangJastip, ReangExpress.',
      'GOOD EXAMPLE: "It is easy. Pick ReangBike on the home screen, fill in the pickup and destination, check the total, then tap order. The app then looks for the nearest driver."'
    ]
  }[bahasa];
  const tamuTeks = {
    dermayu: 'Sing takon kuen TAMU, durung manjing. Jawab mung pitakon umum sing FAQ. Sira laka data pesenane bakabeli data wong mendi bae. Baka deweke takon status pesenane dewek bakabeli data pribadi, ngomong bae kudu manjing dikit.',
    indonesia: 'Yang bertanya adalah TAMU, belum masuk. Jawab HANYA pertanyaan umum dari FAQ. Kamu tidak punya data pesanan atau data siapa pun. Kalau dia tanya status pesanannya sendiri atau data pribadi, bilang harus masuk dulu.',
    english: 'The asker is a GUEST, not logged in. Answer ONLY general questions from the FAQ. You have no order data or anyone data. If they ask about their own order status or personal data, say they must log in first.'
  }[bahasa];
  const konteksLabel = {
    dermayu: ['FAQ resmi:', 'Konteks pesenane: laka, tamune durung manjing.', 'Konteks pesenane sing takon kien, mung duweke dewek:'],
    indonesia: ['FAQ resmi:', 'Konteks pesanan: tidak ada, tamunya belum masuk.', 'Konteks pesanan penanya ini, hanya miliknya sendiri:'],
    english: ['Official FAQ:', 'Order context: none, the guest is not logged in.', 'Order context of this asker, only their own:']
  }[bahasa];
  return [
    ...kepala,
    ...aturanUmum,
    tamu ? tamuTeks : '',
    '',
    konteksLabel[0],
    faqTeks,
    '',
    tamu ? konteksLabel[1] : konteksLabel[2],
    tamu ? '' : konteksOrder
  ].join('\n');
}

/* ---------------- Panggilan AI (server-side, kunci dari env) ---------------- */
async function panggilCloudflare(pertanyaan, konteksOrder, tamu, bahasa) {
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
          { role: 'system', content: promptSistem(konteksOrder, tamu, bahasa) },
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
    teks = teks.replace(/\*\*/g, '').trim();
    return teks ? { jawaban: teks.slice(0, 1200), sumber: 'cloudflare' } : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function panggilGroq(pertanyaan, konteksOrder, tamu, bahasa) {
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
          { role: 'system', content: promptSistem(konteksOrder, tamu, bahasa) },
          { role: 'user', content: pertanyaan }
        ]
      })
    });
    if (!r.ok) return null;
    const data = await r.json();
    const teks = data && data.choices && data.choices[0] &&
      data.choices[0].message && String(data.choices[0].message.content || '').replace(/\*\*/g, '').trim();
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
    // Pilihan bahasa dari halaman; nilai aneh jatuh ke bawaan dermayu.
    let bahasa = normalBahasa(req.body && req.body.bahasa);
    // Minta ganti bahasa lewat chat menang dari pilihan tersimpan.
    const ganti = deteksiGantiBahasa(pertanyaan);
    if (ganti) {
      return sendSuccess(res, {
        jawaban: KONFIRMASI_BAHASA[ganti], eskalasi: false,
        sumber: 'template', tamu, perluLogin: false, bahasa: ganti
      });
    }

    let hasil;
    if (tamu && POLA_ORDER_SENDIRI.test(pertanyaan)) {
      // Order sendiri bukan urusan tamu: arahkan masuk, tanpa panggil AI.
      hasil = jawabTemplate(pertanyaan, true, bahasa);
    } else {
      const konteks = tamu ? '' : await konteksOrderTerakhir(authCtx.uid, bahasa);
      hasil = await panggilCloudflare(pertanyaan, konteks, tamu, bahasa);
      if (!hasil) hasil = await panggilGroq(pertanyaan, konteks, tamu, bahasa);
      if (!hasil) hasil = jawabTemplate(pertanyaan, tamu, bahasa);
    }

    // Eskalasi juga bila AI sendiri menyarankan pemilik.
    const eskalasi = !!hasil.eskalasi || /hubungi admin|hubungi sing duwe|hubungi pemilik|contact the owner/i.test(hasil.jawaban);

    if (authCtx) {
      await logActivity(authCtx, 'cs_ai_asked', 'Pengguna bertanya ke CS AI', {
        targetType: 'cs_ai',
        metadata: { sumber: hasil.sumber, eskalasi, bahasa }
      });
    }
    // Tamu tidak dicatat per orang; tidak ada isi chat di log mana pun.

    return sendSuccess(res, {
      jawaban: hasil.jawaban, eskalasi, sumber: hasil.sumber,
      tamu, perluLogin: !!hasil.perluLogin, bahasa
    });
  } catch (e) {
    console.error('[AI_CS_ERROR]', e && e.message ? e.message : e);
    const cadangan = jawabTemplate('', false, normalBahasa(req.body && req.body.bahasa));
    return sendSuccess(res, { jawaban: cadangan.jawaban, eskalasi: true, sumber: 'template' });
  }
};

// Untuk uji mock saja.
module.exports._test = { saringInput, jawabTemplate, promptSistem, konteksOrderTerakhir, FAQ, POLA_ORDER_SENDIRI, normalBahasa, deteksiGantiBahasa, KONFIRMASI_BAHASA };
