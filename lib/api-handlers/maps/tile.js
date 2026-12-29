const { checkRateLimit } = require('../_lib/rateLimiter');

/**
 * Tile peta cadangan TANPA kunci: hanya OpenStreetMap.
 * Jalur Google Maps berkunci SENGAJA dimatikan: endpoint publik ini
 * tidak boleh jadi proxy penghabis kuota/kunci Google (peta resmi
 * MapLibre + OpenFreeMap tidak butuh kunci sama sekali).
 * GET /api/maps/tile?z=15&x=26238&y=16976
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ ok: false, message: 'Method Not Allowed' });
  }

  // Publik tanpa login: batasi per IP secukupnya untuk satu layar peta.
  if (!checkRateLimit(req, res, { prefix: 'rj_tile', maxRequests: 120, windowMs: 60000 })) {
    return;
  }

  const z = parseInt(req.query.z, 10);
  const x = parseInt(req.query.x, 10);
  const y = parseInt(req.query.y, 10);

  const maxIndex = Number.isInteger(z) && z >= 1 && z <= 19 ? Math.pow(2, z) - 1 : -1;
  if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y) ||
      z < 1 || z > 19 || x < 0 || y < 0 || x > maxIndex || y > maxIndex) {
    return res.status(400).json({ ok: false, message: 'Koordinat tile tidak valid.' });
  }

  try {
    const upstreamRes = await fetch(`https://tile.openstreetmap.org/${z}/${x}/${y}.png`, {
      headers: {
        'User-Agent': 'ReangJek-RJMaps-Indramayu/1.0'
      }
    });

    if (!upstreamRes.ok) {
      return res.status(502).end();
    }

    const imageBuffer = Buffer.from(await upstreamRes.arrayBuffer());
    res.setHeader('Content-Type', upstreamRes.headers.get('content-type') || 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400');
    return res.status(200).send(imageBuffer);
  } catch (_) {
    return res.status(502).end();
  }
};
