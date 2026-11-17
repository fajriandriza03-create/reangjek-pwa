const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { verifyAuth } = require('../_middleware/verifyAuth');
const { requireRole } = require('../_middleware/roleGuard');
const { checkRateLimit } = require('../_lib/rateLimiter');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText,
  sanitizeNumber
} = require('../_lib/responseHelper');

/**
 * Manajemen Katalog Menu, Kategori, Harga Diskon & Stok Habis/Tersedia Resto
 * GET    /api/resto/menu-crud -> Ambil seluruh menu milik resto
 * POST   /api/resto/menu-crud -> Tambah atau edit menu
 * DELETE /api/resto/menu-crud?menuId=xxx -> Hapus menu
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST', 'DELETE'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST', 'DELETE']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['resto', 'super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'resto_menu', maxRequests: 50, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  const restoQuery = await db.collection('resto_profiles').where('ownerUid', '==', authCtx.uid).limit(1).get();
  if (restoQuery.empty) {
    return sendError(res, 'Profil resto belum ditemukan. Buka halaman Dashboard Resto terlebih dahulu.', 404, 'RESTO_NOT_FOUND');
  }
  const restoId = restoQuery.docs[0].id;

  if (req.method === 'GET') {
    const snap = await db.collection('menus').where('restoId', '==', restoId).limit(150).get();
    const menus = snap.docs
      .map((d) => ({ menuId: d.id, ...d.data() }))
      .sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));

    return sendSuccess(res, { restoId, menus });
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const menuId = sanitizeText(body.menuId || '', 80);

    // Toggle cepat ketersediaan stok habis/ada
    if (body.action === 'TOGGLE_STOCK' && menuId) {
      const ref = db.collection('menus').doc(menuId);
      const doc = await ref.get();
      if (!doc.exists || doc.data().restoId !== restoId) {
        return sendError(res, 'Menu tidak ditemukan.', 404, 'MENU_NOT_FOUND');
      }
      const nextAvail = !Boolean(doc.data().isAvailable);
      await ref.update({
        isAvailable: nextAvail,
        updatedAt: FieldValue.serverTimestamp()
      });
      return sendSuccess(res, { menuId, isAvailable: nextAvail }, nextAvail ? 'Stok menu diaktifkan.' : 'Menu ditandai HABIS.');
    }

    const name = sanitizeText(body.name || '', 90);
    const category = sanitizeText(body.category || 'Menu Utama', 45);
    const price = sanitizeNumber(body.price, 0, 500, 10000000);
    const rawDiscount = Number(body.discountPrice || 0);
    const discountPrice = rawDiscount > 0 && rawDiscount < price ? rawDiscount : null;
    const isAvailable = body.isAvailable !== false;

    if (!name || price < 500) {
      return sendError(res, 'Nama menu dan harga minimal Rp 500 wajib diisi.', 400, 'INVALID_MENU_DATA');
    }

    if (menuId) {
      const ref = db.collection('menus').doc(menuId);
      const doc = await ref.get();
      if (!doc.exists || doc.data().restoId !== restoId) {
        return sendError(res, 'Menu tidak ditemukan.', 404, 'MENU_NOT_FOUND');
      }
      await ref.update({
        name,
        category,
        price,
        discountPrice,
        isAvailable,
        updatedAt: FieldValue.serverTimestamp()
      });
      return sendSuccess(res, { menuId }, 'Menu berhasil diperbarui.');
    }

    const newRef = db.collection('menus').doc();
    const payload = {
      menuId: newRef.id,
      restoId,
      name,
      category,
      price,
      discountPrice,
      isAvailable,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    };
    await newRef.set(payload);

    return sendSuccess(res, payload, 'Menu baru berhasil ditambahkan ke katalog!');
  }

  if (req.method === 'DELETE') {
    const menuId = sanitizeText(req.query.menuId || '', 80);
    if (!menuId) {
      return sendError(res, 'Menu ID wajib disertakan.', 400, 'MISSING_MENU_ID');
    }
    const ref = db.collection('menus').doc(menuId);
    const doc = await ref.get();
    if (!doc.exists || doc.data().restoId !== restoId) {
      return sendError(res, 'Menu tidak ditemukan.', 404, 'MENU_NOT_FOUND');
    }
    await ref.delete();
    return sendSuccess(res, { menuId }, 'Menu berhasil dihapus.');
  }
};
