/**
 * Terrain elevation fill for band GPS tracks.
 *
 * The Band 11 Pro does not record altitude for run workouts (17/0A bitmap bit 5
 * is clear and 17/08 tag 0x0B is absent), so elevation has to come from the GPS
 * positions instead of being invented. SRTM 30 m is measured terrain data, not
 * a model estimate, and the source is recorded with every filled track.
 *
 * OpenTopoData rate limits: 100 locations per request, 1 call/second,
 * 1000 calls/day. One request per workout is enough at 30 m resolution.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');

const CACHE_PATH = path.join(__dirname, 'derived', 'elevation-cache.json');
const MAX_PER_REQ = 100;
const ENDPOINT = 'https://api.opentopodata.org/v1/srtm30m';

let cache = null;
function loadCache() {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
  } catch {
    cache = {};
  }
  return cache;
}

function saveCache() {
  try {
    fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
    fs.writeFileSync(CACHE_PATH, JSON.stringify(cache));
  } catch {
    /* cache is an optimisation only */
  }
}

// 5 decimals (~1 m). 3 decimals quantised the whole park into ~14 cells and
// turned smooth terrain into a staircase, so the same run produced different
// elevation gain depending on cache state.
const keyOf = (lat, lon) => `${lat.toFixed(5)},${lon.toFixed(5)}`;

function request(locations) {
  const q = locations.map(([lat, lon]) => `${lat},${lon}`).join('|');
  const url = `${ENDPOINT}?locations=${encodeURIComponent(q)}`;
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'User-Agent': 'hua-node/1.0' } }, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
          try {
            const j = JSON.parse(body);
            resolve((j.results || []).map((r) => r.elevation ?? null));
          } catch (e) {
            reject(e);
          }
        });
      })
      .on('error', reject);
  });
}

function pickIndices(n, max) {
  if (n <= max) return Array.from({ length: n }, (_, i) => i);
  const step = (n - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => Math.round(i * step));
}

/**
 * Fills an altitude array (same length as `latlng`) from SRTM.
 * Returns nulls where the track has no position. Values between sampled points
 * are linearly interpolated, which is honest at 30 m terrain resolution.
 */
async function fillAlt(latlng) {
  const n = latlng.length;
  if (!n) return [];
  const out = new Array(n).fill(null);
  const idx = pickIndices(n, MAX_PER_REQ).filter(
    (i) => Array.isArray(latlng[i]) && latlng[i][0] != null && latlng[i][1] != null
  );
  if (!idx.length) return out;

  const c = loadCache();
  const todo = [];
  for (const i of idx) {
    const [lat, lon] = latlng[i];
    const k = keyOf(lat, lon);
    if (c[k] != null) out[i] = c[k];
    else todo.push({ i, lat, lon, k });
  }

  for (let o = 0; o < todo.length; o += MAX_PER_REQ) {
    const batch = todo.slice(o, o + MAX_PER_REQ);
    let vals = null;
    for (let attempt = 0; attempt < 3 && !vals; attempt++) {
      try {
        vals = await request(batch.map((b) => [b.lat, b.lon]));
      } catch (e) {
        if (attempt === 2) return out; // network down: leave what we have
      }
      await new Promise((r) => setTimeout(r, 1100));
    }
    if (!vals) continue;
    for (let i = 0; i < batch.length; i++) {
      const v = vals[i];
      if (v == null) continue;
      out[batch[i].i] = v;
      c[batch[i].k] = v;
    }
    saveCache();
  }

  // Linear interpolation over the sampled points.
  let prev = -1;
  for (let i = 0; i <= n; i++) {
    if (i === n || out[i] != null) {
      if (prev >= 0 && i < n && out[i] != null && i - prev > 1) {
        const a = out[prev];
        const b = out[i];
        for (let k = prev + 1; k < i; k++) out[k] = a + ((b - a) * (k - prev)) / (i - prev);
      }
      prev = i;
    }
  }
  // Leading/trailing nulls copy the nearest known value.
  const first = out.find((v) => v != null);
  if (first != null) {
    for (let i = 0; i < n && out[i] == null; i++) out[i] = first;
    const lastKnown = [...out].reverse().find((v) => v != null);
    for (let i = n - 1; i >= 0 && out[i] == null; i--) out[i] = lastKnown;
  }
  return out;
}

module.exports = { fillAlt, SOURCE: 'srtm30m' };
