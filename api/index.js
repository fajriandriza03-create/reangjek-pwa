const loaderMap = {
  "admin-ops/live-dispatch": () => require("../lib/api-handlers/admin-ops/live-dispatch"),
  "admin-ops/partner-approval": () => require("../lib/api-handlers/admin-ops/partner-approval"),
  "admin-ops/payment-validate": () => require("../lib/api-handlers/admin-ops/payment-validate"),
  "auth/session": () => require("../lib/api-handlers/auth/session"),
  "customer/order-create": () => require("../lib/api-handlers/customer/order-create"),
  "orders": () => require("../lib/api-handlers/customer/order-create"),
  "customer/order-cancel": () => require("../lib/api-handlers/customer/order-cancel"),
  "customer/order-list": () => require("../lib/api-handlers/customer/order-list"),
  "customer/payment-proof": () => require("../lib/api-handlers/customer/payment-proof"),
  "customer/support-sos": () => require("../lib/api-handlers/customer/support-sos"),
  "driver/extra-fee": () => require("../lib/api-handlers/driver/extra-fee"),
  "driver/orders": () => require("../lib/api-handlers/driver/orders"),
  "driver/order-flow": () => require("../lib/api-handlers/driver/order-flow"),
  "driver/status-location": () => require("../lib/api-handlers/driver/status-location"),
  "driver/wallet-cashout": () => require("../lib/api-handlers/driver/wallet-cashout"),
  "maps/geocode": () => require("../lib/api-handlers/maps/geocode"),
  "maps/tile": () => require("../lib/api-handlers/maps/tile"),
  "resto/menu-crud": () => require("../lib/api-handlers/resto/menu-crud"),
  "resto/orders": () => require("../lib/api-handlers/resto/orders"),
  "resto/store-finance": () => require("../lib/api-handlers/resto/store-finance"),
  "shared/chat": () => require("../lib/api-handlers/shared/chat"),
  "shared/config": () => require("../lib/api-handlers/shared/config"),
  "super-admin/audit-finance": () => require("../lib/api-handlers/super-admin/audit-finance"),
  "super-admin/payment-master": () => require("../lib/api-handlers/super-admin/payment-master"),
  "super-admin/pricing-commission": () => require("../lib/api-handlers/super-admin/pricing-commission"),
  "super-admin/user-rbac": () => require("../lib/api-handlers/super-admin/user-rbac")
};

module.exports = async (req, res) => {
  try {
    const p = (req.url || "").split("?")[0].replace(/^\/api\/?/, "").replace(/\/+$/, "");
    const loadFn = loaderMap[p];
    if (!loadFn) {
      return res.status(404).json({ ok: false, message: "Endpoint tidak ditemukan: " + p });
    }
    const mod = loadFn();
    const fn = mod && (typeof mod === "function" ? mod : mod.default);
    if (typeof fn !== "function") {
      return res.status(500).json({ ok: false, message: "Handler tidak valid untuk: " + p });
    }
    return await fn(req, res);
  } catch (e) {
    console.error("[API_ERROR]", e);
    return res.status(500).json({
      ok: false,
      message: e && e.message ? e.message : "Server Error"
    });
  }
};
