/**
 * Idempotent outbound Band -> huanode -> Strava (.fit.gz) pusher.
 *
 * Guardrails:
 *   - All OAuth secrets & tokens remain strictly server-side (PostgreSQL strava_tokens + env).
 *   - In-memory refresh mutex prevents concurrent token refresh races.
 *   - Configurable STRAVA_API_BASE (future-proof for June 2027 api-v3 migration).
 *   - Uses Authorization: Bearer header only (never query params).
 *   - Persists upload_id + push state atomically in data/meta/strava_push_state.json.
 *   - Polls up to ~75s and treats Strava "duplicate of activity X" as idempotent success.
 *   - Applies shoe (gear_id), title, workout_type & GAP/EF/Td description via PUT.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { URL } = require('url');
const healthStore = require('./health-store');
const endurance = require('./endurance-store');
const fitEncoder = require('./fit-encoder');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUSH_STATE_FILE = path.join(DATA_DIR, 'meta', 'strava_push_state.json');
const STRAVA_API_BASE = (process.env.STRAVA_API_BASE || 'https://www.strava.com/api/v3').replace(/\/$/, '');
const STRAVA_CLIENT_ID = process.env.STRAVA_CLIENT_ID || '';
const STRAVA_CLIENT_SECRET = process.env.STRAVA_CLIENT_SECRET || '';
const PG_HOST = process.env.STRAVA_PG_HOST || '127.0.0.1';
const PG_PORT = Number(process.env.STRAVA_PG_PORT || 5433);
const PG_DB = process.env.STRAVA_PG_DB || 'strava';
const PG_USER = process.env.STRAVA_PG_USER || process.env.USER || 'postgres';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pgPool = null;
let pgTried = false;
let refreshPromise = null; // mutex preventing concurrent refresh_token races

function getPool() {
  if (pgTried) return pgPool;
  pgTried = true;
  for (const mod of [process.env.PG_MODULE, 'pg'].filter(Boolean)) {
    try {
      const { Pool } = require(mod);
      pgPool = new Pool({
        host: PG_HOST,
        port: PG_PORT,
        database: PG_DB,
        user: PG_USER,
        max: 2,
        connectionTimeoutMillis: 4000,
      });
      pgPool.on('error', () => {});
      return pgPool;
    } catch (_) {}
  }
  return null;
}

function readPushState() {
  try {
    if (!fs.existsSync(PUSH_STATE_FILE)) return { schema_version: 1, pushes: {} };
    return JSON.parse(fs.readFileSync(PUSH_STATE_FILE, 'utf8'));
  } catch (_) {
    return { schema_version: 1, pushes: {} };
  }
}

function savePushEntry(canonicalId, patch) {
  const dir = path.dirname(PUSH_STATE_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const state = readPushState();
  state.pushes[canonicalId] = {
    ...(state.pushes[canonicalId] || {}),
    ...patch,
    updated_at: new Date().toISOString(),
  };
  const tmp = `${PUSH_STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, PUSH_STATE_FILE);
  return state.pushes[canonicalId];
}

// ── auto-push queue ───────────────────────────────────────────────────────
// Default OFF. Syncing a workout must never surprise-upload it, and with an
// empty ledger a naive trigger would backfill every run the band ever stored.
function autoPushEnabled() {
  return process.env.STRAVA_AUTO_PUSH === '1';
}

function autoPushMaxAgeDays() {
  const n = Number(process.env.STRAVA_AUTO_PUSH_MAX_AGE_DAYS);
  return Number.isFinite(n) && n > 0 ? n : 7;
}

const inFlight = new Set(); // canonical ids being pushed right now
const autoQueue = []; // { cid, device }
const autoLog = []; // recent outcomes, newest last (bounded)
let draining = false;

// Indirection so tests can hold a push open without touching the network.
let pushRunner = (cid, device) => pushWorkout(cid, device);
function _setPushRunner(fn) {
  pushRunner = typeof fn === 'function' ? fn : ((c, d) => pushWorkout(c, d));
}
function _autoPushSnapshot() {
  return { queued: autoQueue.map((q) => q.cid), inFlight: [...inFlight], log: [...autoLog] };
}

function recordAutoLog(cid, status, detail) {
  autoLog.push({ cid, status, detail: detail || null, at: new Date().toISOString() });
  if (autoLog.length > 50) autoLog.splice(0, autoLog.length - 50);
}

async function mapBandNumbersToCanonical(device) {
  const endurance = require('./endurance-store');
  const index = await endurance.buildWorkoutIndex(device);
  const map = new Map();
  for (const w of Object.values(index.workouts || {})) {
    const n = w.sources?.band?.number;
    if (n != null) map.set(Number(n), w.canonical_id);
  }
  return map;
}

async function drainAutoQueue() {
  if (draining) return;
  draining = true;
  try {
    while (autoQueue.length) {
      const job = autoQueue.shift();
      if (inFlight.has(job.cid)) continue;
      inFlight.add(job.cid);
      try {
        const r = await pushRunner(job.cid, job.device);
        recordAutoLog(job.cid, r.status || 'ok');
      } catch (e) {
        recordAutoLog(job.cid, 'failed', e.message);
      } finally {
        inFlight.delete(job.cid);
      }
    }
  } finally {
    draining = false;
  }
}

/**
 * Called after a workout ingest. Resolves immediately: the push runs on its own
 * serialized loop, so POST /api/health/workouts is never held open.
 */
async function enqueueAutoPush(items, device = 'default') {
  if (!autoPushEnabled()) return { enabled: false, queued: 0 };
  if (!Array.isArray(items) || !items.length) return { enabled: true, queued: 0 };

  const maxAgeS = autoPushMaxAgeDays() * 86400;
  const nowS = Math.floor(Date.now() / 1000);
  const pushes = readPushState().pushes || {};
  const settled = new Set(['pending', 'uploaded', 'processing', 'synced', 'pushed']);

  let byNumber;
  try {
    byNumber = await mapBandNumbersToCanonical(device);
  } catch (_) {
    return { enabled: true, queued: 0 };
  }

  const picked = [];
  for (const it of items) {
    if (!(Number(it.trackLen) > 0)) continue;
    const start = Number(it.startTime) || 0;
    if (!start || nowS - start > maxAgeS) continue;

    const cid = byNumber.get(Number(it.number));
    if (!cid) continue;
    if (settled.has(pushes[cid]?.status)) continue;
    if (inFlight.has(cid)) continue;
    if (autoQueue.some((q) => q.cid === cid)) continue;
    if (picked.some((q) => q.cid === cid)) continue;
    picked.push({ cid, device });
  }

  if (!picked.length) return { enabled: true, queued: 0 };
  autoQueue.push(...picked);
  drainAutoQueue().catch(() => {});
  return { enabled: true, queued: picked.length };
}

/** Test seam: clear queue + inFlight and read/clear the outcome log. */
function _resetAutoPush() {
  autoQueue.length = 0;
  autoLog.length = 0;
  inFlight.clear();
  draining = false;
}

/**
 * Exact URL to open to grant activity:write. Read-only scopes cannot upload,
 * so all four are requested together with a forced consent screen.
 */
function buildAuthorizeUrl(redirectUri) {
  const redirect = redirectUri || process.env.STRAVA_REDIRECT_URI || '';
  const params = new URLSearchParams({
    client_id: STRAVA_CLIENT_ID,
    response_type: 'code',
    redirect_uri: redirect,
    approval_prompt: 'force',
    scope: 'read,profile:read_all,activity:read_all,activity:write',
  });
  return `https://www.strava.com/oauth/authorize?${params.toString()}`;
}

/** Warnings for the OAuth callback: a read-only grant can never upload. */
function scopeWarnings(scopeString) {
  const granted = String(scopeString || '').split(/[,\s]+/).filter(Boolean);
  const warnings = [];
  if (!granted.includes('activity:write')) {
    warnings.push('granted scope lacks activity:write — uploads will fail until re-authorized');
  }
  if (!granted.includes('activity:read_all')) {
    warnings.push('granted scope lacks activity:read_all — history sync will be partial');
  }
  return warnings;
}

function httpJson(method, urlStr, headers, bodyBuf = null) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      {
        method,
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        headers: {
          ...headers,
          ...(bodyBuf ? { 'content-length': bodyBuf.length } : {}),
        },
        timeout: 30000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(raw); } catch (_) {}
          resolve({ status: res.statusCode, json, raw });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('HTTP timeout')));
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

async function loadTokenRow() {
  const pool = getPool();
  if (!pool) return null;
  const r = await pool.query(
    'SELECT athlete_id, access_token, refresh_token, expires_at, scopes FROM strava_tokens ORDER BY updated_at DESC LIMIT 1'
  );
  return r.rows[0] || null;
}

async function getValidAccessToken() {
  const row = await loadTokenRow();
  if (!row) throw new Error('No Strava OAuth token found in PostgreSQL strava_tokens');
  const scopes = String(row.scopes || '');
  if (!scopes.includes('activity:write')) {
    const err = new Error('Strava token lacks activity:write scope — re-authorize OAuth with activity:write');
    err.code = 'MISSING_WRITE_SCOPE';
    throw err;
  }
  const expMs = Date.parse(row.expires_at);
  if (Number.isFinite(expMs) && expMs > Date.now() + 120000) {
    return row.access_token;
  }
  if (!STRAVA_CLIENT_ID || !STRAVA_CLIENT_SECRET) {
    throw new Error('STRAVA_CLIENT_ID / STRAVA_CLIENT_SECRET env vars required to refresh expired token');
  }
  // Mutex: share single in-flight refresh across concurrent callers
  if (!refreshPromise) {
    refreshPromise = (async () => {
      try {
        const payload = Buffer.from(
          JSON.stringify({
            client_id: STRAVA_CLIENT_ID,
            client_secret: STRAVA_CLIENT_SECRET,
            grant_type: 'refresh_token',
            refresh_token: row.refresh_token,
          }),
          'utf8'
        );
        const res = await httpJson(
          'POST',
          'https://www.strava.com/oauth/token',
          { 'content-type': 'application/json' },
          payload
        );
        if (res.status !== 200 || !res.json?.access_token) {
          throw new Error(`Strava token refresh failed (${res.status}): ${res.raw.slice(0, 160)}`);
        }
        const pool = getPool();
        // Preserve scopes: Strava omits `scope` on refresh, and overwriting the
        // column with undefined would silently strip activity:write.
        const refreshedScope = typeof res.json.scope === 'string' && res.json.scope.trim()
          ? res.json.scope
          : row.scopes;
        await pool.query(
          'UPDATE strava_tokens SET access_token=$1, refresh_token=$2, expires_at=to_timestamp($3), scopes=$4, updated_at=now() WHERE athlete_id=$5',
          [res.json.access_token, res.json.refresh_token, res.json.expires_at, refreshedScope, row.athlete_id]
        );
        return res.json.access_token;
      } finally {
        refreshPromise = null;
      }
    })();
  }
  return refreshPromise;
}

function buildMultipart(fields, fileField) {
  const boundary = `----HuaNodeFit${Date.now().toString(16)}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v == null || v === '') continue;
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
        'utf8'
      )
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fileField.name}"; filename="${fileField.filename}"\r\nContent-Type: application/gzip\r\n\r\n`,
      'utf8'
    )
  );
  parts.push(fileField.buffer);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return { boundary, body: Buffer.concat(parts) };
}

function mapWorkoutType(category) {
  if (category === 'race') return 1;
  if (category === 'long_run') return 2;
  if (category === 'tempo' || category === 'threshold' || category === 'intervals') return 3;
  return 0;
}

async function getStatus() {
  let tokenInfo = { configured: false, has_write_scope: false, expires_at: null, scopes: '' };
  try {
    const row = await loadTokenRow();
    if (row) {
      const scopes = String(row.scopes || '');
      tokenInfo = {
        configured: true,
        has_write_scope: scopes.includes('activity:write'),
        expires_at: row.expires_at,
        scopes,
      };
    }
  } catch (_) {}

  const state = readPushState();
  const entries = Object.entries(state.pushes);
  return {
    inbound_frozen: process.env.STRAVA_INBOUND_ENABLED === 'false',
    api_base: STRAVA_API_BASE,
    token: tokenInfo,
    // There is no OAuth callback route on this server: re-auth is done by
    // opening buildAuthorizeUrl() and pasting the code back manually, so the
    // verification the callback would have done lives here instead.
    scope_warnings: tokenInfo.configured ? scopeWarnings(tokenInfo.scopes) : ['no Strava token configured'],
    auto_push: {
      enabled: autoPushEnabled(),
      max_age_days: autoPushMaxAgeDays(),
      queued: autoQueue.length,
      in_flight: [...inFlight],
      recent: autoLog.slice(-10),
    },
    counts: {
      synced: entries.filter(([, v]) => v.status === 'synced').length,
      pending: entries.filter(([, v]) => v.status === 'pending' || v.status === 'uploaded').length,
      failed: entries.filter(([, v]) => v.status === 'failed').length,
    },
    pushes: state.pushes,
  };
}

async function buildWorkoutFitPayload(canonicalId, device = 'default') {
  // `default` must resolve to the band bucket before any store read: the old
  // code resolved the index but read workouts/samples under the raw id.
  const dev = healthStore.resolveDevice('workouts', device);
  const index = await endurance.buildWorkoutIndex(dev);
  let entry = index.workouts[canonicalId];
  if (!entry) {
    // Accept the same aliases analyzeRun does, so the app can ask for
    // band_<startTime> without knowing the canonical index key.
    const clean = String(canonicalId || '').replace(/^strava:/, '');
    entry = Object.values(index.workouts).find(
      (w) =>
        w.sources?.band?.id === clean ||
        w.sources?.strava?.id === clean ||
        (w.merged_aliases || []).includes(canonicalId)
    );
  }
  if (!entry) throw new Error(`Workout not found: ${canonicalId}`);

  const wx = endurance.getWeatherMap().weather[canonicalId] || null;
  let records = [];
  if (entry.sources?.band?.number != null) {
    const match = healthStore.readWorkoutByNumber
      ? healthStore.readWorkoutByNumber(dev, entry.sources.band.number)
      : healthStore.readAll('workouts', dev).find((b) => b.number === entry.sources.band.number || `band_${b.startTime}` === entry.sources.band.id);
    if (match && Array.isArray(match.track)) {
      const S = require('./science');
      const track = match.track;
      const times = track.map((pt) => Number(pt.timestampSec || pt.ts));
      // The 2C blob carries ts/lat/lon only. Stamping the session average on
      // every record makes Strava read a flat HR line as measured data, so join
      // the band's own minute samples exactly the way analyzeRun does.
      const hasTrackHr = track.some((pt) => Number(pt.heartRate ?? pt.hr) > 0);
      const joinedHr = hasTrackHr ? null : endurance.minuteHrSeries(times, dev);
      let cumDist = 0;
      let prevCum = 0;
      for (let i = 0; i < track.length; i++) {
        const pt = track[i];
        const dt = i > 0 ? Math.max(1, times[i] - times[i - 1]) : 0;
        let stepM = 0;
        if (i > 0 && pt.lat != null && track[i - 1].lat != null) {
          stepM = S.haversineM(track[i - 1].lat, track[i - 1].lon, pt.lat, pt.lon);
          // 1 Hz GPS jitter can claim a 19 m/s teleport; a real runner never
          // exceeds 6.5 m/s (2:33/km), so the jump is ignored and distance
          // stays anchored to the band's true total.
          const maxStep = 6.5 * dt;
          if (stepM > maxStep) stepM = 0;
        }
        cumDist += stepM;
        const dd = cumDist - prevCum;
        prevCum = cumDist;
        records.push({
          unixS: times[i],
          lat: pt.lat,
          lon: pt.lon,
          altM: pt.altitude ?? pt.alt ?? null,
          distM: cumDist,
          speedMps: dd > 0 && dt > 0 ? dd / dt : null,
          hr: pt.heartRate ?? pt.hr ?? (joinedHr ? joinedHr[i] : null),
          cadenceSpm: pt.cadence ?? null,
        });
      }
      // 5-second centred smoothing on speed, then session max from the settled
      // middle of the run only.
      const smoothed = records.map((r, i) => {
        const lo = r.unixS - 2.5;
        const hi = r.unixS + 2.5;
        let sum = 0;
        let n = 0;
        for (let j = i; j >= 0 && records[j].unixS >= lo; j--) {
          const v = Number(records[j].speedMps);
          if (Number.isFinite(v) && v > 0) {
            sum += v;
            n++;
          }
        }
        for (let j = i + 1; j < records.length && records[j].unixS <= hi; j++) {
          const v = Number(records[j].speedMps);
          if (Number.isFinite(v) && v > 0) {
            sum += v;
            n++;
          }
        }
        return n ? sum / n : null;
      });
      records.forEach((r, i) => {
        r.speedMps = smoothed[i];
      });
    }
  } else if (entry.sources?.strava?.id) {
    const det = await require('./strava-store').getActivityDetail(entry.sources.strava.id).catch(() => null);
    const streams = det?.streams || {};
    const timeArr = streams.time?.data || [];
    const latlngArr = streams.latlng?.data || [];
    const altArr = streams.altitude?.data || [];
    const distArr = streams.distance?.data || [];
    const hrArr = streams.heartrate?.data || [];
    const cadArr = streams.cadence?.data || [];
    const startUnixS = Math.floor(Date.parse(entry.start_utc) / 1000);
    for (let i = 0; i < timeArr.length; i++) {
      const ll = latlngArr[i];
      records.push({
        unixS: startUnixS + Number(timeArr[i] || 0),
        lat: Array.isArray(ll) ? ll[0] : null,
        lon: Array.isArray(ll) ? ll[1] : null,
        altM: altArr[i] ?? null,
        distM: distArr[i] ?? null,
        speedMps: null,
        hr: hrArr[i] ?? entry.summary.avg_hr_bpm ?? null,
        cadenceSpm: cadArr[i] != null ? Number(cadArr[i]) * 2 : (entry.summary.avg_cadence_spm ?? null),
      });
    }
  }

  // No GPS track (indoor/treadmill): build records from the stored summary and
  // the band's minute HR so Strava gets a real activity instead of an empty FIT.
  if (!records.length) {
    const startS = Math.floor(Date.parse(entry.start_utc) / 1000);
    const durS = Math.max(60, Number(entry.summary.moving_s || entry.summary.elapsed_s) || 60);
    const distM0 = Number(entry.summary.distance_m) || 0;
    const stepS = Math.max(1, Math.round(durS / 600));
    const offsets = [];
    for (let t = 0; t <= durS; t += stepS) offsets.push(t);
    if (offsets[offsets.length - 1] !== durS) offsets.push(durS);
    const joined = endurance.minuteHrSeries(offsets.map((t) => startS + t), dev);
    records = offsets.map((t, i) => ({
      unixS: startS + t,
      lat: null,
      lon: null,
      altM: null,
      distM: distM0 ? (distM0 * t) / durS : null,
      speedMps: distM0 ? distM0 / durS : null,
      hr: (joined && joined[i] != null ? joined[i] : entry.summary.avg_hr_bpm) ?? null,
      cadenceSpm: entry.summary.avg_cadence_spm ?? null,
    }));
  }

  const startUnixS = Math.floor(Date.parse(entry.start_utc) / 1000);
  const lastDistM = records.length ? records[records.length - 1].distM : 0;
  const hrVals = records.map((r) => r.hr).filter((v) => Number(v) > 0);
  const derivedAvgHr = hrVals.length
    ? hrVals.reduce((a, b) => a + b, 0) / hrVals.length
    : null;
  const derivedMaxHr = hrVals.length
    ? hrVals.reduce((a, b) => (b > a ? b : a), 0)
    : null;
  return {
    entry,
    wx,
    fitArgs: {
      startUnixS,
      elapsedS: entry.summary.elapsed_s || entry.summary.moving_s || 60,
      movingS: entry.summary.moving_s || entry.summary.elapsed_s || 60,
      distanceM: entry.summary.distance_m || lastDistM || 0,
      elevGainM: entry.summary.elev_gain_m || 0,
      // Prefer the series actually being written over the stored summary, so
      // the session header can never disagree with the records Strava receives.
      avgHr: derivedAvgHr ?? entry.summary.avg_hr_bpm,
      maxHr: derivedMaxHr ?? entry.summary.max_hr_bpm,
      sportFamily: entry.sport_family,
      tempC: wx?.temp_c ?? null,
      // Max speed ignores GPS settle windows; Strava plots this value.
      avgSpeedMps:
        entry.summary.moving_s > 0 && entry.summary.distance_m
          ? entry.summary.distance_m / entry.summary.moving_s
          : null,
      maxSpeedMps: (() => {
        const settleS = 5;
        const startS0 = startUnixS;
        const endS0 = startUnixS + (entry.summary.elapsed_s || entry.summary.moving_s || 60);
        const mids = records
          .filter((r) => r.unixS >= startS0 + settleS && r.unixS <= endS0 - settleS)
          .map((r) => Number(r.speedMps))
          .filter((v) => Number.isFinite(v) && v > 0);
        return mids.length ? Math.max(...mids) : null;
      })(),
      records,
    },
  };
}

async function buildWorkoutFit(canonicalId, device = 'default') {
  const { fitArgs } = await buildWorkoutFitPayload(canonicalId, device);
  return fitEncoder.encodeWorkoutFit(fitArgs);
}

/**
 * Deterministic Strava external_id so the same run can never be uploaded twice
 * under two ids. Shape: huaband-<device>-<workoutNumber>-<startTs>.
 */
function externalIdFor(canonicalId, entry, device) {
  const band = entry?.sources?.band;
  if (!band || band.number == null) return canonicalId;
  const mac = String(device || 'default').replace(/[^0-9A-Za-z]+/g, '').toLowerCase();
  const startS = Math.floor(Date.parse(entry.start_utc) / 1000) || 0;
  return `huaband-${mac}-${band.number}-${startS}`;
}

async function pushWorkout(canonicalId, device = 'default') {
  const { entry, wx, fitArgs } = await buildWorkoutFitPayload(canonicalId, device);

  const pushState = readPushState().pushes[canonicalId];
  if (entry.sources?.strava?.id && pushState?.status === 'synced') {
    return { ok: true, status: 'already_synced', strava_activity_id: entry.sources.strava.id };
  }

  const token = await getValidAccessToken();
  const ann = endurance.getAnnotations().annotations[canonicalId] || {};
  const shoesRes = await endurance.getShoesWithMileage(device);
  const shoe = shoesRes.shoes.find((s) => s.shoe_id === ann.shoe_id || (ann.shoe_id == null && s.is_default_for_run));

  const fitGz = fitEncoder.encodeWorkoutFitGz(fitArgs);

  savePushEntry(canonicalId, { status: 'pending', bytes_gz: fitGz.length });

  const title = ann.title || entry.summary.title || 'HuaBand Workout';
  const descParts = [];
  if (ann.notes) descParts.push(ann.notes);
  if (wx?.dew_point_c != null) descParts.push(`Td ${wx.dew_point_c}°C (+${wx.heat_penalty_pct}%)`);
  const description = descParts.join(' · ');

  const { boundary, body } = buildMultipart(
    {
      data_type: 'fit.gz',
      external_id: externalIdFor(canonicalId, entry, device),
      name: title,
      description,
    },
    { name: 'file', filename: `${canonicalId}.fit.gz`, buffer: fitGz }
  );

  const upRes = await httpJson(
    'POST',
    `${STRAVA_API_BASE}/uploads`,
    {
      authorization: `Bearer ${token}`,
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    body
  );

  if (upRes.status >= 400 || !upRes.json?.id) {
    savePushEntry(canonicalId, { status: 'failed', last_error: `upload HTTP ${upRes.status}: ${upRes.raw.slice(0, 160)}` });
    throw new Error(`Strava upload failed (${upRes.status}): ${upRes.raw.slice(0, 160)}`);
  }

  const uploadId = upRes.json.id;
  // Prefer the string form: Strava activity ids exceed 2^53 for newer uploads.
  const uploadIdStr = upRes.json.id_str || String(uploadId);
  savePushEntry(canonicalId, { status: 'uploaded', upload_id: uploadId });

  // Poll up to ~75s (3, 5, 8, 12, 15, 25s), never faster than 1s.
  let activityId = upRes.json.activity_id_str || upRes.json.activity_id || null;
  for (const waitS of [3, 5, 8, 12, 15, 25]) {
    if (activityId) break;
    await sleep(Math.max(1000, waitS * 1000));
    const poll = await httpJson(
      'GET',
      `${STRAVA_API_BASE}/uploads/${uploadIdStr}`,
      { authorization: `Bearer ${token}` }
    );
    const polledId = poll.json?.activity_id_str || poll.json?.activity_id;
    if (polledId) {
      activityId = polledId;
      break;
    }
    const errText = String(poll.json?.error || '');
    if (errText) {
      // Strava rejects a re-upload with "duplicate of activity 12345678".
      // That is a successful, idempotent outcome — record the id, do not retry.
      const dupId = parseDuplicateActivityId(errText);
      if (dupId) {
        activityId = dupId;
        break;
      }
      savePushEntry(canonicalId, { status: 'failed', upload_id: uploadId, last_error: errText });
      throw new Error(`Strava processing error: ${errText}`);
    }
  }

  if (!activityId) {
    return { ok: true, status: 'processing', upload_id: uploadId };
  }

  // Apply metadata (shoe gear_id, title, workout_type, description) via PUT
  const putPayload = Buffer.from(
    JSON.stringify({
      name: title,
      description,
      ...(shoe?.strava_gear_id ? { gear_id: shoe.strava_gear_id } : {}),
      ...(ann.category ? { workout_type: mapWorkoutType(ann.category) } : {}),
    }),
    'utf8'
  );
  await httpJson(
    'PUT',
    `${STRAVA_API_BASE}/activities/${activityId}`,
    {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    putPayload
  ).catch(() => {});

  savePushEntry(canonicalId, {
    status: 'synced',
    upload_id: uploadId,
    strava_activity_id: String(activityId),
    last_error: null,
  });

  return {
    ok: true,
    status: 'synced',
    upload_id: uploadId,
    strava_activity_id: String(activityId),
  };
}

/** Strava reports a re-upload as "duplicate of activity <id>". */
function parseDuplicateActivityId(errText) {
  const m = String(errText || '').match(/duplicate of activity\s+(\d+)/i);
  return m ? m[1] : null;
}

module.exports = {
  getStatus,
  pushWorkout,
  buildWorkoutFit,
  buildWorkoutFitPayload,
  enqueueAutoPush,
  autoPushEnabled,
  autoPushMaxAgeDays,
  buildAuthorizeUrl,
  scopeWarnings,
  externalIdFor,
  parseDuplicateActivityId,
  _resetAutoPush,
  _setPushRunner,
  _autoPushSnapshot,
  _savePushEntry: savePushEntry,
  _readPushState: readPushState,
};
