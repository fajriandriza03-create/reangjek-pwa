const path = require('path');
const fs = require('fs');

module.exports = async (req, res) => {
  try {
    // Ambil path setelah /api/ (contoh: /api/auth/session -> auth/session)
    const urlPath = (req.url || '').split('?')[0].replace(/^\/api\/?/, '').replace(/\/+$/, '');
    const handlersRoot = path.join(process.cwd(), 'lib', 'api-handlers');

    // Cegah akses langsung ke folder internal _lib atau _middleware
    if (!urlPath || urlPath.startsWith('_') || urlPath.includes('/_')) {
      return res.status(404).json({ ok: false, error: 'Endpoint tidak ditemukan' });
    }

    // Cari file handler yang cocok (misal auth/session.js atau auth/session/index.js)
    const candidates = [
      path.join(handlersRoot, `${urlPath}.js`),
      path.join(handlersRoot, urlPath, 'index.js')
    ];

    const targetFile = candidates.find((filePath) => {
      const resolved = path.resolve(filePath);
      return resolved.startsWith(path.resolve(handlersRoot)) && fs.existsSync(resolved);
    });

    if (!targetFile) {
      return res.status(404).json({ ok: false, error: `Rute /api/${urlPath} tidak ditemukan` });
    }

    const handler = require(targetFile);
    const fn = typeof handler === 'function' ? handler : handler.default;

    if (typeof fn !== 'function') {
      return res.status(500).json({ ok: false, error: 'Handler API tidak valid' });
    }

    return await fn(req, res);
  } catch (err) {
    console.error('[API Router Error]', err);
    return res.status(500).json({ ok: false, error: err.message || 'Internal Server Error' });
  }
};
