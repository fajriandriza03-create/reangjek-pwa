const { checkRateLimit } = require('../_lib/rateLimiter');

/**
 * Proxy Google Maps Hybrid/Satellite Tile & OpenStreetMap Fallback
 * Menjaga GOOGLE_MAPS_API_KEY tetap tersembunyi di server Vercel (Zero-Key-Leak).
 * GET /api/maps/tile?z=15&x=26238&y=16976&layer=hybrid
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ ok: false, message: 'Method Not Allowed' });
  }

  if (!checkRateLimit(req, res, { prefix: 'rj_tile', maxRequests: 250, windowMs: 60000 })) {
    return;
  }

  const z = parseInt(req.query.z, 10);
  const x = parseInt(req.query.x, 10);
  const y = parseInt(req.query.y, 10);
  const layer = req.query.layer === 'satellite' ? 's' : 'y'; // y = hybrid (satelit + nama jalan), s = satelit murni

  if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y) || z < 1 || z > 20) {
    return res.status(400).json({ ok: false, message: 'Koordinat tile tidak valid.' });
  }

  const googleApiKey = process.env.GOOGLE_MAPS_API_KEY;

  // Gunakan Google Maps Tile Server jika API Key dikonfigurasi, atau fallback ke OSM Tile
  const upstreamUrl = googleApiKey
    ? `https://mt1.google.com/vt/lyrs=${layer}&x=${x}&y=${y}&z=${z}&key=${encodeURIComponent(googleApiKey)}`
    : `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;

  try {
    const upstreamRes = await fetch(upstreamUrl, {
      headers: {
        'User-Agent': 'ReangJek-RJMaps-Indramayu/1.0'
      }
    });

    if (!upstreamRes.ok) {
      // Fallback otomatis ke OSM jika kuota/akses tile Google bermasalah
      const fallbackRes = await fetch(`https://tile.openstreetmap.org/${z}/${x}/${y}.png`, {
        headers: { 'User-Agent': 'ReangJek-RJMaps-Indramayu/1.0' }
      });

      if (!fallbackRes.ok) {
        return res.status(502).end();
      }

      const fallbackBuffer = Buffer.from(await fallbackRes.arrayBuffer());
      res.setHeader('Content-Type', fallbackRes.headers.get('content-type') || 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400');
      return res.status(200).send(fallbackBuffer);
    }

    const imageBuffer = Buffer.from(await upstreamRes.arrayBuffer());
    res.setHeader('Content-Type', upstreamRes.headers.get('content-type') || 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400');
    return res.status(200).send(imageBuffer);
  } catch (_) {
    return res.status(502).end();
  }
};
