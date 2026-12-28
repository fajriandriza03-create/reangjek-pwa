const { db } = require('../_lib/firebaseAdmin');
const { sendSuccess, sendError, methodNotAllowed } = require('../_lib/responseHelper');
const { requireSuperAdmin, tsToIso, fail } = require('./_shared');

/**
 * Log aktivitas lengkap semua role — hanya super_admin.
 *
 * GET /api/admin/activity-logs?q=&role=
 *   Cari orang dari nama/email/nomor HP (ketik sebagian) + saring role.
 * GET /api/admin/activity-logs?uid=&action=&from=&to=&limit=
 *   Garis waktu aktivitas satu orang, terbaru di atas.
 *   action = awalan kode aksi (mis. order, driver, cashout) atau kosong.
 *   from/to = tanggal YYYY-MM-DD (Asia/Jakarta).
 *
 * Hemat kuota Spark & tanpa composite index: query satu field dengan
 * batas dokumen, penyaringan lanjutan di memori server. Skala pilot
 * (ratusan pengguna) aman; bila pengguna sudah ribuan, pencarian nama
 * perlu indeks khusus.
 */

const VALID_ROLES = ['customer', 'driver', 'resto', 'lapak_umkm', 'admin_ops', 'super_admin'];
const ROLE_LABELS = {
  customer: 'Pelanggan',
  driver: 'Driver',
  resto: 'Restoran',
  lapak_umkm: 'Lapak UMKM',
  admin_ops: 'Admin',
  super_admin: 'Pemilik'
};

function digits(s) {
  return String(s || '').replace(/\D/g, '');
}

function personOut(doc) {
  const d = doc.data() || {};
  return {
    uid: doc.id,
    name: d.name || '(tanpa nama)',
    email: d.email || '',
    phone: d.phone || '',
    role: VALID_ROLES.includes(d.role) ? d.role : 'customer',
    roleLabel: ROLE_LABELS[d.role] || 'Pelanggan',
    status: d.status || 'active',
    verificationStatus: d.verificationStatus || '',
    isOnline: Boolean(d.isOnline)
  };
}

async function searchPeople(req, res) {
  const q = String(req.query?.q || '').trim().toLowerCase().slice(0, 80);
  const role = String(req.query?.role || '').trim();
  if (role && !VALID_ROLES.includes(role)) {
    return sendError(res, 'Role tidak dikenal.', 400, 'INVALID_ROLE');
  }
  let query = db.collection('users');
  if (role) query = query.where('role', '==', role);
  const snap = await query.limit(role ? 200 : 300).get();
  const qDigits = digits(q);
  const people = snap.docs
    .map(personOut)
    .filter((p) => {
      if (!q) return true;
      if (p.name.toLowerCase().includes(q)) return true;
      if (p.email.toLowerCase().includes(q)) return true;
      if (qDigits.length >= 3 && digits(p.phone).includes(qDigits)) return true;
      return false;
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'id'))
    .slice(0, 30);
  return sendSuccess(res, { people, count: people.length });
}

function logOut(doc, source) {
  const d = doc.data() || {};
  return {
    id: doc.id,
    source,
    action: d.action || '',
    summary: d.summary || d.action || '',
    targetType: d.targetType || '',
    targetId: d.targetId || '',
    metadata: d.metadata && typeof d.metadata === 'object' ? d.metadata : {},
    createdAt: tsToIso(d.createdAt)
  };
}

async function timeline(req, res, uid) {
  const actionFilter = String(req.query?.action || '').trim().toLowerCase().slice(0, 40);
  const from = String(req.query?.from || '').trim();
  const to = String(req.query?.to || '').trim();
  let limit = Number(req.query?.limit || 50);
  if (!Number.isFinite(limit)) limit = 50;
  limit = Math.max(1, Math.min(100, Math.floor(limit)));

  const userSnap = await db.collection('users').doc(uid).get();
  if (!userSnap.exists) return sendError(res, 'Orang ini tidak ditemukan.', 404, 'USER_NOT_FOUND');
  const person = personOut(userSnap);

  const [actSnap, adminSnap] = await Promise.all([
    db.collection('activity_logs').where('actorUid', '==', uid).limit(200).get(),
    // Riwayat lama super admin dari admin_logs ikut ditampilkan agar tidak hilang.
    db.collection('admin_logs').where('actorUid', '==', uid).limit(100).get()
  ]);

  let logs = actSnap.docs.map((d) => logOut(d, 'activity'));
  const seen = new Set(logs.map((l) => [l.action, l.summary, l.targetId, String(l.createdAt || '').slice(0, 16)].join('|')));
  for (const doc of adminSnap.docs) {
    const l = logOut(doc, 'admin');
    const key = [l.action, l.summary, l.targetId, String(l.createdAt || '').slice(0, 16)].join('|');
    if (!seen.has(key)) logs.push(l);
  }

  logs = logs.filter((l) => {
    if (actionFilter && !String(l.action).toLowerCase().startsWith(actionFilter)) return false;
    if (from && (!l.createdAt || l.createdAt.slice(0, 10) < from)) return false;
    if (to && (!l.createdAt || l.createdAt.slice(0, 10) > to)) return false;
    return true;
  });
  logs.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const total = logs.length;
  logs = logs.slice(0, limit);

  return sendSuccess(res, {
    person,
    logs,
    count: logs.length,
    total,
    note: 'Log lengkap mulai tercatat sejak fitur ini live. Aktivitas sebelum itu tidak ditampilkan karena memang belum tercatat.'
  });
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;
  try {
    const uid = String(req.query?.uid || '').trim().slice(0, 80);
    if (uid) return await timeline(req, res, uid);
    return await searchPeople(req, res);
  } catch (err) {
    return fail(res, err, '[ADMIN_ACTIVITY_LOGS_ERROR]');
  }
};
