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
const { logActivity, rupiah } = require('../shared/activity-log');

/**
 * Foto menu yang boleh disimpan: URL https pendek atau foto kecil
 * data:image (jpeg/png/webp/gif) base64 maks ~220 ribu karakter,
 * sama dengan yang ditampilkan shared/catalog. Selain itu ditolak
 * supaya javascript:/data raksasa tidak ikut tersimpan.
 */
function cleanMenuImage(value) {
  if (typeof value !== 'string') return '';
  const url = value.trim();
  if (!url) return '';
  if (/\s/.test(url)) return null;
  if (url.startsWith('data:')) {
    if (url.length > 220000) return null;
    return /^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(url) ? url : null;
  }
  if (url.length > 2048) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch (_) {
    return null;
  }
}

/**
 * Manajemen Katalog GrabMerchant:
 * Alur Ketat: Kategori -> Variasi -> Menu/Produk & Toggle Stok 1-Klik
 */
module.exports = async function handler(req, res) {
  if (!['GET', 'POST', 'DELETE'].includes(req.method)) {
    return methodNotAllowed(res, ['GET', 'POST', 'DELETE']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;
  if (!requireRole(authCtx, res, ['resto', 'lapak_umkm', 'super_admin'])) return;

  if (!checkRateLimit(req, res, { prefix: 'resto_menu', maxRequests: 80, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  const restoQuery = await db.collection('resto_profiles').where('ownerUid', '==', authCtx.uid).limit(1).get();
  if (restoQuery.empty) {
    return sendError(res, authCtx.user.role === 'lapak_umkm'
      ? 'Profil Lapak UMKM belum ditemukan. Daftarkan lapak dulu.'
      : 'Profil toko belum ditemukan. Buka halaman Pesanan terlebih dahulu.', 404, 'RESTO_NOT_FOUND');
  }

  const restoRef = restoQuery.docs[0].ref;
  const restoData = restoQuery.docs[0].data() || {};
  const restoId = restoQuery.docs[0].id;
  const categories = Array.isArray(restoData.menuCategories) ? restoData.menuCategories : [];
  const variations = Array.isArray(restoData.menuVariations) ? restoData.menuVariations : [];

  if (req.method === 'GET') {
    const snap = await db.collection('menus').where('restoId', '==', restoId).limit(200).get();
    const menus = snap.docs
      .map((d) => ({ menuId: d.id, ...d.data() }))
      .sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));

    return sendSuccess(res, {
      restoId,
      storeType: restoData.storeType || 'food',
      categories,
      variations,
      menus
    });
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const action = sanitizeText(body.action || 'SAVE_MENU', 40).toUpperCase();

    // 1. Kelola Kategori Menu (Langkah 1 GrabMerchant)
    if (action === 'ADD_CATEGORY') {
      const catName = sanitizeText(body.name, 50);
      if (!catName) return sendError(res, 'Nama kategori wajib diisi.', 400, 'INVALID_CATEGORY');
      if (categories.some((c) => c.toLowerCase() === catName.toLowerCase())) {
        return sendError(res, 'Kategori tersebut sudah ada.', 400, 'DUPLICATE_CATEGORY');
      }
      const nextCats = [...categories, catName];
      await restoRef.update({ menuCategories: nextCats, updatedAt: FieldValue.serverTimestamp() });
      await logActivity(authCtx, 'menu_category_added', `Menambah kategori menu "${catName}".`,
        { targetType: 'resto', targetId: restoId });
      return sendSuccess(res, { categories: nextCats }, 'Kategori berhasil ditambahkan.');
    }

    if (action === 'DELETE_CATEGORY') {
      const catName = sanitizeText(body.name, 50);
      const nextCats = categories.filter((c) => c !== catName);
      await restoRef.update({ menuCategories: nextCats, updatedAt: FieldValue.serverTimestamp() });
      await logActivity(authCtx, 'menu_category_deleted', `Menghapus kategori menu "${catName}".`,
        { targetType: 'resto', targetId: restoId });
      return sendSuccess(res, { categories: nextCats }, 'Kategori dihapus.');
    }

    // 2. Kelola Variasi / Topping / Level (Langkah 2 GrabMerchant)
    if (action === 'ADD_VARIATION') {
      const groupName = sanitizeText(body.groupName, 60);
      const rawOptions = Array.isArray(body.options) ? body.options : [];
      if (!groupName || !rawOptions.length) {
        return sendError(res, 'Nama grup variasi dan minimal 1 opsi wajib diisi.', 400, 'INVALID_VARIATION');
      }
      const seenLabels = new Set();
      const cleanOptions = rawOptions.slice(0, 15).map((opt) => ({
        label: sanitizeText(opt.label, 50),
        extraPrice: Math.round(Math.max(0, Math.min(500000, sanitizeNumber(opt.extraPrice, 0)))),
        // Stok per variasi: null = tidak dibatasi, 0 = habis.
        stock: opt.stock == null || opt.stock === '' ? null
          : Math.max(0, Math.min(100000, Math.floor(sanitizeNumber(opt.stock, 0)))),
        isAvailable: opt.isAvailable !== false
      })).filter((o) => {
        if (!o.label) return false;
        const key = o.label.toLowerCase();
        if (seenLabels.has(key)) return false;
        seenLabels.add(key);
        return true;
      });
      if (!cleanOptions.length) {
        return sendError(res, 'Minimal 1 opsi variasi wajib diisi.', 400, 'INVALID_VARIATION');
      }

      const minChoose = body.required
        ? Math.max(1, Math.min(cleanOptions.length, Math.floor(sanitizeNumber(body.minChoose, 1)) || 1))
        : Math.max(0, Math.min(cleanOptions.length, Math.floor(sanitizeNumber(body.minChoose, 0)) || 0));
      const maxChoose = Math.max(minChoose,
        Math.min(cleanOptions.length, Math.floor(sanitizeNumber(body.maxChoose, body.required ? 1 : cleanOptions.length)) || cleanOptions.length));
      const newVar = {
        varId: 'var_' + Date.now(),
        groupName,
        required: Boolean(body.required),
        minChoose,
        maxChoose,
        options: cleanOptions
      };
      const nextVars = [...variations, newVar];
      await restoRef.update({ menuVariations: nextVars, updatedAt: FieldValue.serverTimestamp() });
      await logActivity(authCtx, 'menu_variation_added', `Menambah grup variasi menu "${groupName}".`,
        { targetType: 'resto', targetId: restoId });
      return sendSuccess(res, { variations: nextVars }, 'Grup variasi berhasil disimpan.');
    }

    if (action === 'DELETE_VARIATION') {
      const varId = sanitizeText(body.varId, 60);
      const nextVars = variations.filter((v) => v.varId !== varId);
      await restoRef.update({ menuVariations: nextVars, updatedAt: FieldValue.serverTimestamp() });
      await logActivity(authCtx, 'menu_variation_deleted', 'Menghapus grup variasi menu.',
        { targetType: 'resto', targetId: restoId });
      return sendSuccess(res, { variations: nextVars }, 'Grup variasi dihapus.');
    }

    // 2b. Ubah stok / status satu opsi variasi
    if (action === 'SET_VARIATION_OPTION') {
      const varId = sanitizeText(body.varId, 60);
      const label = sanitizeText(body.optionLabel || body.label, 50);
      let found = false;
      const nextVars = variations.map((g) => {
        if (g.varId !== varId) return g;
        return {
          ...g,
          options: (Array.isArray(g.options) ? g.options : []).map((o) => {
            if (String(o.label).toLowerCase() !== label.toLowerCase()) return o;
            found = true;
            return {
              ...o,
              stock: body.stock == null || body.stock === '' ? null
                : Math.max(0, Math.min(100000, Math.floor(sanitizeNumber(body.stock, 0)))),
              isAvailable: typeof body.isAvailable === 'boolean' ? body.isAvailable : o.isAvailable !== false
            };
          })
        };
      });
      if (!found) return sendError(res, 'Opsi variasi tidak ditemukan.', 404, 'VARIATION_OPTION_NOT_FOUND');
      await restoRef.update({ menuVariations: nextVars, updatedAt: FieldValue.serverTimestamp() });
      await logActivity(authCtx, 'menu_variation_option_updated',
        `Mengubah stok/status opsi variasi "${label}".`,
        { targetType: 'resto', targetId: restoId });
      return sendSuccess(res, { variations: nextVars }, 'Stok variasi diperbarui.');
    }

    // 3. Toggle cepat ketersediaan stok habis/ada
    const menuId = sanitizeText(body.menuId || '', 80);
    if (action === 'TOGGLE_STOCK' && menuId) {
      const ref = db.collection('menus').doc(menuId);
      const doc = await ref.get();
      if (!doc.exists || doc.data().restoId !== restoId) {
        return sendError(res, 'Produk tidak ditemukan.', 404, 'MENU_NOT_FOUND');
      }
      // Katalog menganggap isAvailable kosong = tersedia, jadi toggle
      // pertama pada menu lama harus menandai HABIS, bukan tersedia lagi.
      const nextAvail = doc.data().isAvailable === false;
      await ref.update({
        isAvailable: nextAvail,
        updatedAt: FieldValue.serverTimestamp()
      });
      await logActivity(authCtx, 'menu_stock_toggled',
        nextAvail ? `Mengaktifkan lagi menu "${doc.data().name || menuId}".` : `Menandai menu "${doc.data().name || menuId}" habis.`,
        { targetType: 'menu', targetId: menuId, metadata: { restoId } });
      return sendSuccess(res, { menuId, isAvailable: nextAvail }, nextAvail ? 'Stok diaktifkan kembali.' : 'Produk ditandai HABIS.');
    }

    // 4. Tambah / Edit Produk (Langkah 3 GrabMerchant - Wajib pilih kategori)
    const name = sanitizeText(body.name, 100);
    const category = sanitizeText(body.category, 50);
    const desc = sanitizeText(body.desc || '', 240);
    const price = Math.round(sanitizeNumber(body.price, 0));
    const promoPrice = Math.round(sanitizeNumber(body.promoPrice, 0));
    const imageUrl = cleanMenuImage(body.imageUrl || body.photoUrl || '');
    if (imageUrl === null) {
      return sendError(res, 'Foto menu tidak valid. Unggah ulang foto kecilnya.', 400, 'INVALID_IMAGE');
    }
    const linkedVariationIds = Array.isArray(body.variationIds)
      ? body.variationIds.map((v) => sanitizeText(v, 60)).filter(Boolean)
      : [];

    if (price > 2000000) {
      return sendError(res, 'Harga produk terlalu besar. Periksa lagi.', 400, 'PRICE_TOO_BIG');
    }
    const knownVarIds = new Set(variations.map((v) => v.varId));
    if (linkedVariationIds.some((id) => !knownVarIds.has(id))) {
      return sendError(res, 'Ada grup variasi yang tidak ditemukan. Muat ulang lalu coba lagi.', 400, 'VARIATION_NOT_FOUND');
    }
    if (!name || price <= 0) {
      return sendError(res, 'Nama produk dan harga wajib diisi dengan benar.', 400, 'INVALID_MENU');
    }
    if (!category) {
      return sendError(res, 'Pilih kategori terlebih dahulu sebelum menyimpan produk.', 400, 'CATEGORY_REQUIRED');
    }

    const payload = {
      restoId,
      ownerUid: authCtx.uid,
      name,
      category,
      desc,
      price,
      promoPrice: promoPrice > 0 && promoPrice < price ? promoPrice : 0,
      imageUrl,
      variationIds: linkedVariationIds,
      isAvailable: body.isAvailable !== false,
      updatedAt: FieldValue.serverTimestamp()
    };

    if (menuId) {
      const ref = db.collection('menus').doc(menuId);
      const existing = await ref.get();
      if (!existing.exists || existing.data().restoId !== restoId) {
        return sendError(res, 'Produk tidak ditemukan.', 404, 'MENU_NOT_FOUND');
      }
      await ref.update(payload);
      await logActivity(authCtx, 'menu_updated',
        `Mengubah menu "${name}" menjadi ${rupiah(price)}.`,
        { targetType: 'menu', targetId: menuId, metadata: { restoId, amount: price } });
      return sendSuccess(res, { menuId, ...payload }, 'Produk berhasil diperbarui.');
    }

    const newRef = db.collection('menus').doc();
    await newRef.set({
      ...payload,
      createdAt: FieldValue.serverTimestamp()
    });
    await logActivity(authCtx, 'menu_created',
      `Menambah menu baru "${name}" seharga ${rupiah(price)}.`,
      { targetType: 'menu', targetId: newRef.id, metadata: { restoId, amount: price } });
    return sendSuccess(res, { menuId: newRef.id, ...payload }, 'Produk baru ditambahkan ke katalog.', 201);
  }

  if (req.method === 'DELETE') {
    const menuId = sanitizeText(req.query?.menuId || '', 80);
    if (!menuId) return sendError(res, 'menuId wajib disertakan.', 400, 'MISSING_MENU_ID');
    const ref = db.collection('menus').doc(menuId);
    const doc = await ref.get();
    if (!doc.exists || doc.data().restoId !== restoId) {
      return sendError(res, 'Produk tidak ditemukan.', 404, 'MENU_NOT_FOUND');
    }
    const deletedName = doc.data().name || menuId;
    await ref.delete();
    await logActivity(authCtx, 'menu_deleted', `Menghapus menu "${deletedName}".`,
      { targetType: 'menu', targetId: menuId, metadata: { restoId } });
    return sendSuccess(res, { deletedId: menuId }, 'Produk dihapus dari katalog.');
  }
};
