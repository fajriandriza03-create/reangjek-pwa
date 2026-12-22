/**
 * Validasi harga makanan/belanja di server.
 * HP pembeli hanya mengirim ID menu + pilihan variasi + jumlah.
 * Harga, nama, dan ketersediaan selalu diambil dari database.
 * Nol biaya: hanya Firestore yang sudah ada.
 */

function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/[<>]/g, '').trim().slice(0, max || 100);
}

/**
 * @param db Firestore Admin
 * @param restoId ID dokumen resto_profiles
 * @param rawItems item dari HP: {menuId|id, qty, variations:[{varId, optionLabel|label}]}
 * @returns {Promise<{items:Array, subtotal:number}|{error:string, code:string}>}
 */
async function validateMenuItems(db, restoId, rawItems) {
  const restoSnap = await db.collection('resto_profiles').doc(restoId).get();
  if (!restoSnap.exists) return { error: 'Restoran tidak ditemukan.', code: 'RESTO_NOT_FOUND' };
  const resto = restoSnap.data() || {};
  if (resto.isOpen === false) return { error: 'Restoran sedang tutup.', code: 'RESTO_CLOSED' };

  const variationGroups = Array.isArray(resto.menuVariations) ? resto.menuVariations : [];
  const groupById = new Map(variationGroups.map((g) => [g.varId, g]));

  const items = [];
  let subtotal = 0;

  for (const raw of (Array.isArray(rawItems) ? rawItems : []).slice(0, 30)) {
    const menuId = cleanText(raw.menuId || raw.id, 80);
    const qty = Math.max(1, Math.min(99, Math.floor(Number(raw.qty || raw.quantity || 1)) || 1));
    if (!menuId) return { error: 'Ada menu tanpa ID. Muat ulang katalog lalu coba lagi.', code: 'MENU_ID_REQUIRED' };

    const menuSnap = await db.collection('menus').doc(menuId).get();
    if (!menuSnap.exists) return { error: 'Menu tidak ditemukan di katalog restoran.', code: 'MENU_NOT_FOUND' };
    const menu = menuSnap.data() || {};
    if (menu.restoId !== restoId) return { error: 'Menu bukan milik restoran ini.', code: 'MENU_WRONG_RESTO' };
    if (menu.isAvailable === false) return { error: `Menu "${menu.name || menuId}" sedang habis.`, code: 'MENU_UNAVAILABLE' };

    const basePrice = Number(menu.promoPrice > 0 && menu.promoPrice < menu.price ? menu.promoPrice : menu.price);
    if (!Number.isFinite(basePrice) || basePrice <= 0) {
      return { error: `Harga menu "${menu.name || menuId}" belum diatur restoran.`, code: 'MENU_PRICE_INVALID' };
    }

    // Variasi: hanya grup yang terhubung ke menu ini yang sah.
    const linkedIds = Array.isArray(menu.variationIds) ? menu.variationIds : [];
    const chosen = Array.isArray(raw.variations) ? raw.variations
      : (Array.isArray(raw.selectedOptions) ? raw.selectedOptions : []);
    const chosenByGroup = new Map();
    for (const c of chosen.slice(0, 20)) {
      const varId = cleanText(c.varId || c.groupId, 60);
      const label = cleanText(c.optionLabel || c.label, 50);
      if (!varId || !label) continue;
      if (!chosenByGroup.has(varId)) chosenByGroup.set(varId, []);
      chosenByGroup.get(varId).push(label);
    }

    let extraPerUnit = 0;
    const cleanVariations = [];
    for (const varId of linkedIds) {
      const group = groupById.get(varId);
      if (!group) continue;
      const labels = chosenByGroup.get(varId) || [];
      const minChoose = group.required ? Math.max(1, Number(group.minChoose || 1)) : Number(group.minChoose || 0);
      const maxChoose = Math.max(minChoose, Number(group.maxChoose || (group.required ? 1 : 99)));
      if (labels.length < minChoose) {
        return { error: `Pilih ${group.groupName || 'variasi'} untuk "${menu.name}".`, code: 'VARIATION_REQUIRED' };
      }
      if (labels.length > maxChoose) {
        return { error: `Pilihan ${group.groupName || 'variasi'} maksimal ${maxChoose}.`, code: 'VARIATION_TOO_MANY' };
      }
      const options = Array.isArray(group.options) ? group.options : [];
      for (const label of labels) {
        const opt = options.find((o) => String(o.label).toLowerCase() === label.toLowerCase());
        if (!opt) return { error: `Pilihan "${label}" tidak ada di ${group.groupName || 'variasi'}.`, code: 'VARIATION_INVALID' };
        if (opt.isAvailable === false || (opt.stock != null && Number(opt.stock) <= 0)) {
          return { error: `Pilihan "${opt.label}" sedang habis.`, code: 'VARIATION_UNAVAILABLE' };
        }
        const extra = Math.max(0, Number(opt.extraPrice || 0));
        extraPerUnit += extra;
        cleanVariations.push({ varId, groupName: group.groupName || '', optionLabel: opt.label, extraPrice: extra });
      }
    }
    // Pilihan variasi yang tidak terhubung ke menu ditolak, bukan diabaikan diam-diam.
    for (const varId of chosenByGroup.keys()) {
      if (!linkedIds.includes(varId)) {
        return { error: 'Ada pilihan variasi yang tidak berlaku untuk menu ini.', code: 'VARIATION_NOT_LINKED' };
      }
    }

    const unitPrice = basePrice + extraPerUnit;
    subtotal += unitPrice * qty;
    items.push({
      menuId,
      name: cleanText(menu.name, 100),
      qty,
      price: unitPrice,
      basePrice,
      variations: cleanVariations,
      note: cleanText(raw.note, 150)
    });
  }

  if (!items.length) return { error: 'Keranjang masih kosong.', code: 'CART_EMPTY' };
  return { items, subtotal, restoName: cleanText(resto.name, 120) };
}

module.exports = { validateMenuItems };
