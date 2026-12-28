const { db, FieldValue } = require('../_lib/firebaseAdmin');

/**
 * Log aktivitas lengkap semua role (pelanggan, driver, restoran, lapak UMKM,
 * admin_ops, super_admin) untuk dilihat super admin di panel.
 *
 * Aturan hemat kuota Firestore (Spark gratis): hanya kejadian penting
 * yang dicatat. JANGAN pakai untuk update lokasi, polling, heartbeat,
 * atau baca data biasa.
 *
 * Aturan privasi: tanpa kata sandi, token, isi chat pribadi, foto,
 * nomor rekening/SIM utuh, atau koordinat lokasi.
 *
 * Fail-open: kegagalan mencatat log tidak boleh menggagalkan aksi
 * utama pengguna. Error hanya ditulis ke console server.
 */

const VALID_ROLES = ['customer', 'driver', 'resto', 'lapak_umkm', 'admin_ops', 'super_admin'];
const SENSITIVE_KEYS = /(pass|token|secret|photo|image|chat|message|rekening|accountnumber|sim|ktp|lat|lng|coordinate)/i;

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max || 200);
}

function cleanMetadata(metadata) {
  const out = {};
  if (!metadata || typeof metadata !== 'object') return out;
  for (const [key, value] of Object.entries(metadata).slice(0, 10)) {
    if (SENSITIVE_KEYS.test(key)) continue;
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'string' && value) out[key] = cleanText(value, 120);
  }
  return out;
}

/**
 * Catat satu aktivitas.
 * actor: authCtx ({ uid, email, user }) atau objek { uid, name, email, role }.
 * opts: { targetType, targetId, metadata }
 */
async function logActivity(actor, action, summary, opts) {
  try {
    const user = (actor && actor.user) || {};
    const uid = cleanText((actor && actor.uid) || user.uid || '', 80);
    if (!uid || !action) return;
    const roleRaw = cleanText((actor && actor.role) || user.role || 'customer', 30);
    const role = VALID_ROLES.includes(roleRaw) ? roleRaw : 'customer';
    const o = opts || {};
    await db.collection('activity_logs').add({
      actorUid: uid,
      actorName: cleanText((actor && actor.name) || user.name || '', 80),
      actorEmail: cleanText((actor && actor.email) || user.email || '', 120).toLowerCase(),
      actorRole: role,
      action: cleanText(action, 60),
      summary: cleanText(summary, 300),
      targetType: cleanText(o.targetType || '', 40),
      targetId: cleanText(o.targetId || '', 80),
      metadata: cleanMetadata(o.metadata),
      createdAt: FieldValue.serverTimestamp()
    });
  } catch (err) {
    console.error('[ACTIVITY_LOG_ERROR]', err && err.message ? err.message : err);
  }
}

function rupiah(amount) {
  const n = Math.round(Number(amount || 0));
  return 'Rp' + n.toLocaleString('id-ID');
}

module.exports = { logActivity, rupiah, VALID_ROLES };
