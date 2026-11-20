const { verifyAuth } = require('../_middleware/verifyAuth');
const { checkRateLimit } = require('../_lib/rateLimiter');
const {
  INDRAMAYU_BOUNDS,
  INDRAMAYU_POIS,
  isInsideIndramayu
} = require('../_lib/geoIndramayu');
const {
  sendSuccess,
  sendError,
  methodNotAllowed,
  sanitizeText
} = require('../_lib/responseHelper');

/**
 * Pencarian Alamat, Reverse Geocoding, & POI Hijau Wilayah Kabupaten Indramayu
 * GET /api/maps/geocode?q=pasar+jatibarang
 * GET /api/maps/geocode?lat=-6.3264&lng=108.3200
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'GET') {
    return methodNotAllowed(res, ['GET']);
  }

  const authCtx = await verifyAuth(req, res);
  if (!authCtx) return;

  if (!checkRateLimit(req, res, { prefix: 'rj_geocode', maxRequests: 50, windowMs: 60000, uid: authCtx.uid })) {
    return;
  }

  const q = sanitizeText(req.query.q || '', 120);
  const lat = req.query.lat !== undefined ? Number(req.query.lat) : null;
  const lng = req.query.lng !== undefined ? Number(req.query.lng) : null;
  const googleApiKey = process.env.GOOGLE_MAPS_API_KEY;

  // Mode 1: Reverse Geocoding dari koordinat peta (Pinpoint)
  if (lat !== null && lng !== null && Number.isFinite(lat) && Number.isFinite(lng)) {
    if (!isInsideIndramayu(lat, lng)) {
      return sendError(
        res,
        'Titik lokasi berada di luar jangkauan layanan Kabupaten Indramayu.',
        400,
        'OUTSIDE_INDRAMAYU'
      );
    }

    // Cek apakah dekat dengan POI populer Indramayu (radius < 150 meter)
    const nearbyPoi = INDRAMAYU_POIS.find((poi) => {
      const dLat = Math.abs(poi.lat - lat);
      const dLng = Math.abs(poi.lng - lng);
      return dLat < 0.0013 && dLng < 0.0013;
    });

    if (nearbyPoi) {
      return sendSuccess(res, {
        address: `${nearbyPoi.name}, Kec. ${nearbyPoi.district}, Kab. Indramayu`,
        shortName: nearbyPoi.name,
        district: nearbyPoi.district,
        lat,
        lng,
        isPoi: true
      });
    }

    try {
      if (googleApiKey) {
        const gUrl = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&language=id&key=${encodeURIComponent(googleApiKey)}`;
        const gRes = await fetch(gUrl);
        const gData = await gRes.json();
        if (gData.status === 'OK' && gData.results?.[0]) {
          const formatted = gData.results[0].formatted_address;
          return sendSuccess(res, {
            address: formatted,
            shortName: formatted.split(',')[0],
            lat,
            lng,
            isPoi: false
          });
        }
      }

      // Fallback OpenStreetMap Nominatim
      const osmUrl = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&accept-language=id`;
      const osmRes = await fetch(osmUrl, {
        headers: { 'User-Agent': 'ReangJek-Indramayu/1.0' }
      });
      const osmData = await osmRes.json();
      const displayName = osmData.display_name || `Titik Lokasi Indramayu (${lat.toFixed(5)}, ${lng.toFixed(5)})`;

      return sendSuccess(res, {
        address: displayName,
        shortName: osmData.name || displayName.split(',')[0],
        lat,
        lng,
        isPoi: false
      });
    } catch (_) {
      return sendSuccess(res, {
        address: `Koordinat Indramayu (${lat.toFixed(5)}, ${lng.toFixed(5)})`,
        shortName: 'Titik Peta Indramayu',
        lat,
        lng,
        isPoi: false
      });
    }
  }

  // Mode 2: Jika query kosong, kembalikan daftar POI Hijau Indramayu
  if (!q || q.length < 2) {
    return sendSuccess(res, {
      results: INDRAMAYU_POIS.map((poi) => ({
        name: poi.name,
        address: `Kec. ${poi.district}, Kabupaten Indramayu`,
        lat: poi.lat,
        lng: poi.lng,
        isPoi: true
      }))
    });
  }

  // Mode 3: Pencarian teks lokasi khusus Indramayu
  const lowerQ = q.toLowerCase();
  const matchedPois = INDRAMAYU_POIS.filter(
    (poi) => poi.name.toLowerCase().includes(lowerQ) || poi.district.toLowerCase().includes(lowerQ)
  ).map((poi) => ({
    name: poi.name,
    address: `Kec. ${poi.district}, Kabupaten Indramayu`,
    lat: poi.lat,
    lng: poi.lng,
    isPoi: true
  }));

  try {
    let remoteResults = [];

    if (googleApiKey) {
      const searchQuery = `${q}, Indramayu, Jawa Barat`;
      const gUrl = `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(
        searchQuery
      )}&language=id&key=${encodeURIComponent(googleApiKey)}`;
      const gRes = await fetch(gUrl);
      const gData = await gRes.json();

      if (gData.status === 'OK' && Array.isArray(gData.results)) {
        remoteResults = gData.results
          .filter((item) => {
            const pLat = item.geometry?.location?.lat;
            const pLng = item.geometry?.location?.lng;
            return isInsideIndramayu(pLat, pLng);
          })
          .slice(0, 20)
          .map((item) => ({
            name: item.name,
            address: item.formatted_address,
            lat: item.geometry.location.lat,
            lng: item.geometry.location.lng,
            isPoi: false
          }));
      }
    } else {
      const viewbox = `${INDRAMAYU_BOUNDS.minLng},${INDRAMAYU_BOUNDS.maxLat},${INDRAMAYU_BOUNDS.maxLng},${INDRAMAYU_BOUNDS.minLat}`;
      const osmUrl = `https://nominatim.openstreetmap.org/search?format=jsonv2&q=${encodeURIComponent(
        q + ' Indramayu'
      )}&viewbox=${viewbox}&bounded=1&limit=20&addressdetails=1&accept-language=id`;
      const osmRes = await fetch(osmUrl, {
        headers: { 'User-Agent': 'ReangJek-Indramayu/1.0' }
      });
      const osmList = await osmRes.json();

      if (Array.isArray(osmList)) {
        remoteResults = osmList
          .filter((item) => isInsideIndramayu(Number(item.lat), Number(item.lon)))
          .map((item) => ({
            name: item.name || item.display_name.split(',')[0],
            address: item.display_name,
            lat: Number(item.lat),
            lng: Number(item.lon),
            isPoi: false
          }));
      }
    }

    return sendSuccess(res, {
      results: [...matchedPois, ...remoteResults].slice(0, 25)
    });
  } catch (_) {
    return sendSuccess(res, {
      results: matchedPois
    });
  }
};
