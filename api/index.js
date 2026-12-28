const loaderMap = {
  "auth/session": () => require("../lib/api-handlers/auth/session"),
  "auth/activity": () => require("../lib/api-handlers/auth/activity"),
  "customer/order-create": () => require("../lib/api-handlers/customer/order-create"),
  "orders": () => require("../lib/api-handlers/customer/order-create"),
  "customer/order-cancel": () => require("../lib/api-handlers/customer/order-cancel"),
  "customer/order-list": () => require("../lib/api-handlers/customer/order-list"),
  "customer/ride-quote": () => require("../lib/api-handlers/customer/ride-quote"),
  "customer/notifications": () => require("../lib/api-handlers/customer/notifications"),
  "customer/wallet": () => require("../lib/api-handlers/customer/wallet"),
  "customer/nearby-drivers": () => require("../lib/api-handlers/customer/nearby-drivers"),
  "customer/payment-proof": () => require("../lib/api-handlers/customer/payment-proof"),
  "customer/qris-claim": () => require("../lib/api-handlers/customer/qris-claim"),
  "customer/transfer-claim": () => require("../lib/api-handlers/customer/transfer-claim"),
  "customer/receipt-approve": () => require("../lib/api-handlers/customer/receipt-approve"),
  "customer/support-sos": () => require("../lib/api-handlers/customer/support-sos"),
  "driver/extra-fee": () => require("../lib/api-handlers/driver/extra-fee"),
  "driver/orders": () => require("../lib/api-handlers/driver/orders"),
  "driver/profile": () => require("../lib/api-handlers/driver/profile"),
  "driver/receipt": () => require("../lib/api-handlers/driver/receipt"),
  "driver/order-flow": () => require("../lib/api-handlers/driver/order-flow"),
  "driver/status-location": () => require("../lib/api-handlers/driver/status-location"),
  "driver/wallet-cashout": () => require("../lib/api-handlers/driver/wallet-cashout"),
  "maps/geocode": () => require("../lib/api-handlers/maps/geocode"),
  "maps/tile": () => require("../lib/api-handlers/maps/tile"),
  "resto/menu-crud": () => require("../lib/api-handlers/resto/menu-crud"),
  "resto/orders": () => require("../lib/api-handlers/resto/orders"),
  "resto/store-finance": () => require("../lib/api-handlers/resto/store-finance"),
  "lapak/profile": () => require("../lib/api-handlers/lapak/profile"),
  "lapak/follow": () => require("../lib/api-handlers/lapak/follow"),
  "shared/receipt-photo": () => require("../lib/api-handlers/shared/receipt-photo"),
  "shared/catalog": () => require("../lib/api-handlers/shared/catalog"),
  "shared/promos": () => require("../lib/api-handlers/shared/promos"),
  "shared/reviews": () => require("../lib/api-handlers/shared/reviews"),
  "shared/support-ticket": () => require("../lib/api-handlers/shared/support-ticket"),
  "shared/chat": () => require("../lib/api-handlers/shared/chat"),
  "shared/config": () => require("../lib/api-handlers/shared/config"),
  "shared/ai-cs": () => require("../lib/api-handlers/shared/ai-cs"),
  "shared/tts": () => require("../lib/api-handlers/shared/tts"),
  "admin/overview": () => require("../lib/api-handlers/admin/overview"),
  "admin/users": () => require("../lib/api-handlers/admin/users"),
  "admin/user-action": () => require("../lib/api-handlers/admin/user-action"),
  "admin/orders": () => require("../lib/api-handlers/admin/orders"),
  "admin/finance": () => require("../lib/api-handlers/admin/finance"),
  "admin/settings": () => require("../lib/api-handlers/admin/settings"),
  "admin/logs": () => require("../lib/api-handlers/admin/logs"),
  "admin/partners": () => require("../lib/api-handlers/admin/partners"),
  "admin/ops": () => require("../lib/api-handlers/admin/ops"),
  "admin/reports": () => require("../lib/api-handlers/admin/reports"),
  "admin/finance-report": () => require("../lib/api-handlers/admin/finance-report"),
  "admin/promos": () => require("../lib/api-handlers/admin/promos"),
  "admin/qris-verify": () => require("../lib/api-handlers/admin/qris-verify"),
  "admin/activity-logs": () => require("../lib/api-handlers/admin/activity-logs"),
  "ops/overview": () => require("../lib/api-handlers/ops/overview"),
  "ops/orders": () => require("../lib/api-handlers/ops/orders"),
  "ops/partners": () => require("../lib/api-handlers/ops/partners"),
  "ops/customers": () => require("../lib/api-handlers/ops/customers"),
  "ops/tickets": () => require("../lib/api-handlers/ops/tickets"),
  "ops/promos": () => require("../lib/api-handlers/ops/promos"),
  "ops/activity": () => require("../lib/api-handlers/ops/activity")
};

module.exports = async (req, res) => {
  try {
    const p = (req.url || "").split("?")[0].replace(/^\/api\/?/, "").replace(/\/+$/, "");
    const loadFn = loaderMap[p];
    if (!loadFn) {
      return res.status(404).json({ ok: false, code: "NOT_FOUND", message: "Endpoint tidak ditemukan." });
    }
    const mod = loadFn();
    const fn = mod && (typeof mod === "function" ? mod : mod.default);
    if (typeof fn !== "function") {
      return res.status(500).json({ ok: false, code: "INTERNAL_ERROR", message: "Terjadi kesalahan pada server. Silakan coba lagi." });
    }
    return await fn(req, res);
  } catch (e) {
    console.error("[API_ERROR]", e);
    return res.status(500).json({
      ok: false,
      code: "INTERNAL_ERROR",
      message: "Terjadi kesalahan pada server. Silakan coba lagi."
    });
  }
};
