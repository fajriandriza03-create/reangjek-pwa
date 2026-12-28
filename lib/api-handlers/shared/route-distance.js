'use strict';
/**
 * Jarak rute mengikuti jalan untuk tarif ReangJek (keputusan Yuti:
 * jangan tarik lurus). Server yang meminta rute; frontend hanya tampil.
 *
 * Urutan penyedia (nol biaya):
 * 1. openrouteservice bila OPENROUTESERVICE_API_KEY ada di env Vercel
 *    (Standard gratis: directions 2.000/hari, 40/menit; kunci server saja).
 * 2. Geoapify bila GEOAPIFY_API_KEY ada di env Vercel
 *    (gratis 3.000 kredit/hari, 5 req/detik; kunci server saja).
 * 3. OSRM demo publik HANYA bila ROUTE_ALLOW_OSRM_DEMO=1 (prototipe/pilot
 *    non-komersial; fair-use maks 1 req/detik, tanpa jaminan uptime,
 *    bukan fondasi produksi komersial).
 * Tanpa penyedia yang sah -> lempar RouteUnavailableError. TIDAK PERNAH
 * diam-diam balik ke garis lurus untuk tarif.
 *
 * Hemat kuota: cache di memori per instance (kunci koordinat dibulatkan
 * 5 desimal + profil, TTL 24 jam, maks 500 entri) dan antrean laju
 * global per penyedia. Pemanggil hanya menghitung saat titik berubah.
 */
const cache = new Map();
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX = 500;
let lastCallAt = 0;
let queue = Promise.resolve();

class RouteUnavailableError extends Error {
  constructor(message) {
    super(message || 'Rute jalan belum bisa dihitung. Coba lagi sebentar.');
    this.code = 'ROUTE_UNAVAILABLE';
  }
}

function profileFor(serviceType) {
  // ORS/Geoapify tidak punya profil motor; rute jalan mobil dipakai
  // untuk motor dan mobil (jalan yang sama, bukan garis lurus).
  return serviceType === 'reangcar' ? 'driving-car' : 'driving-car';
}

function cacheKey(profile, from, to) {
  const r = (n) => Number(n).toFixed(5);
  return [profile, r(from.lat), r(from.lng), r(to.lat), r(to.lng)].join('|');
}

function throttle(minGapMs) {
  const run = async () => {
    const wait = Math.max(0, lastCallAt + minGapMs - Date.now());
    if (wait) await new Promise((res) => setTimeout(res, wait));
    lastCallAt = Date.now();
  };
  queue = queue.then(run, run);
  return queue;
}

async function fetchJson(url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 8000);
  try {
    const res = await fetch(url, { ...(options || {}), signal: ctrl.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function normalize(distanceMeters, durationSeconds, coordinates, source) {
  const km = Number(distanceMeters) / 1000;
  if (!Number.isFinite(km) || km <= 0) throw new RouteUnavailableError();
  return {
    distanceKm: Math.max(0.1, Math.min(200, Number(km.toFixed(2)))),
    durationMin: Math.max(1, Math.round(Number(durationSeconds || 0) / 60)),
    // Koordinat rute [lng,lat] untuk digambar frontend (dibatasi).
    geometry: Array.isArray(coordinates) ? coordinates.slice(0, 600) : [],
    source
  };
}

async function viaOrs(profile, from, to, apiKey) {
  await throttle(1600); // di bawah 40/menit
  const data = await fetchJson(
    'https://api.heigit.org/openrouteservice/v2/directions/' + profile + '/geojson',
    {
      method: 'POST',
      headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        coordinates: [[from.lng, from.lat], [to.lng, to.lat]],
        instructions: false
      })
    }
  );
  const f = data && data.features && data.features[0];
  const s = f && f.properties && f.properties.summary;
  if (!f || !s) throw new RouteUnavailableError();
  return normalize(s.distance, s.duration, f.geometry && f.geometry.coordinates, 'openrouteservice');
}

async function viaGeoapify(from, to, apiKey) {
  await throttle(250); // di bawah 5/detik
  const url = 'https://api.geoapify.com/v1/routing?waypoints=' +
    encodeURIComponent(from.lat + ',' + from.lng + '|' + to.lat + ',' + to.lng) +
    '&mode=drive&apiKey=' + encodeURIComponent(apiKey);
  const data = await fetchJson(url);
  const f = data && data.features && data.features[0];
  const p = f && f.properties;
  if (!f || !p) throw new RouteUnavailableError();
  let coords = [];
  const g = f.geometry || {};
  if (g.type === 'LineString') coords = g.coordinates;
  else if (g.type === 'MultiLineString') coords = [].concat.apply([], g.coordinates || []);
  return normalize(p.distance, p.time, coords, 'geoapify');
}

async function viaOsrmDemo(from, to) {
  await throttle(1100); // fair-use demo maks 1 req/detik
  const url = 'https://router.project-osrm.org/route/v1/driving/' +
    from.lng + ',' + from.lat + ';' + to.lng + ',' + to.lat +
    '?overview=full&geometries=geojson';
  const data = await fetchJson(url, {
    headers: { 'User-Agent': 'ReangJek-Indramayu/1.0 (pilot)' }
  });
  const r = data && data.routes && data.routes[0];
  if (!r) throw new RouteUnavailableError();
  return normalize(r.distance, r.duration, r.geometry && r.geometry.coordinates, 'osrm-demo');
}

/**
 * Rute jalan dari -> ke. Lempar RouteUnavailableError bila gagal;
 * pemanggil wajib menampilkan pesan jujur + coba lagi, bukan tarif lurus.
 */
async function roadRoute(serviceType, from, to) {
  const profile = profileFor(serviceType);
  const key = cacheKey(profile, from, to);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  const orsKey = process.env.OPENROUTESERVICE_API_KEY;
  const geoKey = process.env.GEOAPIFY_API_KEY;
  let value = null;
  let lastErr = null;
  if (orsKey) {
    try { value = await viaOrs(profile, from, to, orsKey); } catch (e) { lastErr = e; }
  }
  if (!value && geoKey) {
    try { value = await viaGeoapify(from, to, geoKey); } catch (e) { lastErr = e; }
  }
  if (!value && process.env.ROUTE_ALLOW_OSRM_DEMO === '1') {
    try { value = await viaOsrmDemo(from, to); } catch (e) { lastErr = e; }
  }
  if (!value) {
    throw new RouteUnavailableError(
      lastErr
        ? 'Rute jalan belum bisa dihitung. Coba lagi sebentar.'
        : 'Rute jalan belum diatur di server. Hubungi admin.'
    );
  }
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { at: Date.now(), value });
  return value;
}

module.exports = { roadRoute, RouteUnavailableError };
