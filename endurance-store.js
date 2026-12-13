/**
 * 3-tier endurance metadata & derived analytics store for huanode.
 *
 *   data/meta/     -> athlete_profile.json, shoes.json, workout_annotations.json, workout_weather.json
 *   data/derived/  -> workout_index.json, daily_rollup.json, workouts/<canonical_id>.analytics.json
 *
 * All writes are atomic (.tmp -> renameSync). Never touches strava_tokens / mcp_tokens.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const healthStore = require('./health-store');
const stravaStore = require('./strava-store');
const S = require('./science');
const elevationFill = require('./elevation');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const META_DIR = path.join(DATA_DIR, 'meta');
const DERIVED_DIR = path.join(DATA_DIR, 'derived');
const DERIVED_WORKOUTS_DIR = path.join(DERIVED_DIR, 'workouts');

const TZ_OFFSET_S = 8 * 3600; // Asia/Kuala_Lumpur (UTC+8)
const ALLOWED_CATEGORIES = new Set([
  'easy', 'recovery', 'long_run', 'tempo', 'threshold', 'intervals',
  'race', 'strength', 'plyometrics', 'cycling', 'cross_train',
]);
const ALLOWED_ZONES = new Set(['E', 'M', 'T', 'I', 'R', null]);

const RAM_TTL_MS = 60000;
const _ramIndex = new Map();
const _ramRollup = new Map();

function invalidateRamCache() {
  _ramIndex.clear();
  _ramRollup.clear();
}

function ensureDirs() {
  for (const d of [META_DIR, DERIVED_DIR, DERIVED_WORKOUTS_DIR]) {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  }
}

function writeJsonAtomic(filePath, obj) {
  ensureDirs();
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function localDateFromEpochS(epochS) {
  return new Date((epochS + TZ_OFFSET_S) * 1000).toISOString().slice(0, 10);
}

/**
 * Per-run HR computed by analyzeRun (which can join the band's minute samples),
 * so the daily rollup does not lose TRIMP for a run whose stored summary only
 * carried a min/max pair. Returns null unless the cache is current.
 */
function cachedAnalyticsAvgHr(cid) {
  const a = readJson(path.join(DERIVED_WORKOUTS_DIR, `${cid}.analytics.json`), null);
  if (!a || a.science_version !== S.SCIENCE_VERSION) return null;
  const v = a.summary && a.summary.avg_hr_bpm;
  return v != null && Number(v) > 30 ? Number(v) : null;
}

function sportFamily(raw) {
  const s = String(raw || '').toLowerCase();
  if (s.includes('run') || s === '1' || s === '4' || s === '13') return 'run';
  if (s.includes('walk') || s.includes('hike') || s === '2' || s === '5') return 'walk';
  if (s.includes('ride') || s.includes('cycl') || s.includes('bike') || s === '3' || s === '6') return 'ride';
  if (s.includes('strength') || s.includes('weight') || s.includes('gym') || s.includes('workout')) return 'strength';
  return 'other';
}

/**
 * Minute-resolution HR from the band's own samples store, resampled onto a run
 * timeline. The band records one HR reading per minute, so a point is only
 * filled when a reading brackets it within `windowS`; nothing is extrapolated
 * across a gap. This is what makes a band run's HR series readable when its
 * 1 Hz track carries no per-point HR (GPU blob only stores ts/lat/lon).
 */
function minuteHrSeries(timeS, device, windowS = 180) {
  if (!timeS.length) return null;
  let rows;
  try {
    const from = timeS[0] - windowS;
    const to = timeS[timeS.length - 1] + windowS;
    rows = healthStore
      .readAll('samples', device)
      .filter((r) => r.ts >= from && r.ts <= to && Number(r.hr) > 30 && Number(r.hr) < 220)
      .sort((a, b) => a.ts - b.ts);
  } catch (_) {
    return null;
  }
  if (rows.length < 2) return null;
  const out = [];
  let j = 0;
  for (const t of timeS) {
    while (j + 1 < rows.length && rows[j + 1].ts <= t) j++;
    const a = rows[j];
    const b = rows[Math.min(j + 1, rows.length - 1)];
    const da = Math.abs(a.ts - t);
    const db = Math.abs(b.ts - t);
    if (b.ts !== a.ts && da <= windowS && db <= windowS) {
      const w = (t - a.ts) / (b.ts - a.ts);
      out.push(a.hr + (b.hr - a.hr) * S.clamp(w, 0, 1));
    } else if (da <= windowS) {
      out.push(a.hr);
    } else if (db <= windowS) {
      out.push(b.hr);
    } else {
      out.push(null);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Meta store accessors
// ---------------------------------------------------------------------------

function defaultProfile() {
  return {
    schema_version: S.SCHEMA_VERSION,
    updated_at: new Date().toISOString(),
    timezone: 'Asia/Kuala_Lumpur',
    sex: 'male',
    birth_year: 2003,
    weight_kg: 57.0,
    height_cm: null,
    hr: {
      hr_max_bpm: 195,
      hr_max_source: 'default_estimate',
      hr_max_candidate: null,
      rhr_fallback_bpm: 54,
      lt1_hr_bpm: 152,
      lt2_hr_bpm: 176,
      threshold_source: 'karvonen_default',
    },
    vdot: {
      current_vdot: 30.8,
      correction_factor_k: 1.0,
      calibrated_from_id: null,
      calibrated_at: null,
    },
    load: {
      srpe_to_trimp_factor: 0.30,
      srpe_calibration_samples: 0,
      ctl_days: 42,
      atl_days: 7,
    },
    goals: {
      target_race_name: '',
      target_race_date: null,
      target_distance_m: 21097.5,
      target_time_s: null,
    },
  };
}

function getProfile() {
  const p = path.join(META_DIR, 'athlete_profile.json');
  const existing = readJson(p, null);
  if (existing) return existing;
  const def = defaultProfile();
  writeJsonAtomic(p, def);
  return def;
}

function patchProfile(patch) {
  const cur = getProfile();
  const next = {
    ...cur,
    updated_at: new Date().toISOString(),
    ...(patch.timezone ? { timezone: String(patch.timezone) } : {}),
    ...(patch.sex ? { sex: String(patch.sex) } : {}),
    ...(patch.birth_year != null ? { birth_year: Number(patch.birth_year) } : {}),
    ...(patch.weight_kg != null ? { weight_kg: Number(patch.weight_kg) } : {}),
    ...(patch.height_cm !== undefined
      ? { height_cm: patch.height_cm == null ? null : Number(patch.height_cm) }
      : {}),
    hr: { ...cur.hr, ...(patch.hr || {}) },
    vdot: { ...cur.vdot, ...(patch.vdot || {}) },
    load: { ...cur.load, ...(patch.load || {}) },
    goals: { ...cur.goals, ...(patch.goals || {}) },
  };
  writeJsonAtomic(path.join(META_DIR, 'athlete_profile.json'), next);
  invalidateRamCache();
  return next;
}

function getAnnotations() {
  return readJson(path.join(META_DIR, 'workout_annotations.json'), {
    schema_version: S.SCHEMA_VERSION,
    annotations: {},
  });
}

function saveAnnotation(body) {
  const id = String(body.canonical_id || '').trim();
  if (!id) throw new Error('canonical_id required');
  const store = getAnnotations();
  const prev = store.annotations[id] || {};
  const next = {
    ...prev,
    updated_at: new Date().toISOString(),
  };
  if (body.category !== undefined) {
    if (body.category !== null && !ALLOWED_CATEGORIES.has(body.category)) {
      throw new Error(`invalid category: ${body.category}`);
    }
    next.category = body.category;
  }
  if (body.planned_zone !== undefined) {
    if (!ALLOWED_ZONES.has(body.planned_zone)) {
      throw new Error(`invalid planned_zone: ${body.planned_zone}`);
    }
    next.planned_zone = body.planned_zone;
  }
  if (body.is_race_effort !== undefined) next.is_race_effort = Boolean(body.is_race_effort);
  if (body.exclude_from_vo2max !== undefined) next.exclude_from_vo2max = Boolean(body.exclude_from_vo2max);
  if (body.shoe_id !== undefined) next.shoe_id = body.shoe_id ? String(body.shoe_id) : null;
  if (body.rpe !== undefined) {
    next.rpe = body.rpe == null ? null : S.clamp(Number(body.rpe), 1, 10);
  }
  if (body.fueling !== undefined) next.fueling = body.fueling;
  if (body.soreness !== undefined) {
    next.soreness = body.soreness == null ? null : S.clamp(Number(body.soreness), 1, 5);
  }
  if (body.pain_site !== undefined) next.pain_site = body.pain_site ? String(body.pain_site) : null;
  if (body.notes !== undefined) next.notes = String(body.notes || '').slice(0, 1000);

  store.annotations[id] = next;
  writeJsonAtomic(path.join(META_DIR, 'workout_annotations.json'), store);
  invalidateRamCache();
  return next;
}

function getWeatherMap() {
  return readJson(path.join(META_DIR, 'workout_weather.json'), {
    schema_version: S.SCHEMA_VERSION,
    weather: {},
  });
}

function saveWeatherForWorkout(canonicalId, w) {
  const map = getWeatherMap();
  const adj = S.heatAdjustment(w.temp_c, w.rh_pct, false);
  map.weather[canonicalId] = {
    source: w.source || 'live',
    fetched_at: new Date().toISOString(),
    lat: w.lat ?? null,
    lon: w.lon ?? null,
    temp_c: S.round(w.temp_c, 1),
    rh_pct: S.round(w.rh_pct, 0),
    dew_point_c: adj.dew_point_c,
    heat_sum_f: adj.heat_sum_f,
    wind_mps: w.wind_mps != null ? S.round(w.wind_mps, 1) : null,
    heat_penalty_pct: adj.heat_penalty_pct,
  };
  writeJsonAtomic(path.join(META_DIR, 'workout_weather.json'), map);
  invalidateRamCache();
  return map.weather[canonicalId];
}

function getShoesRaw() {
  return readJson(path.join(META_DIR, 'shoes.json'), {
    schema_version: S.SCHEMA_VERSION,
    shoes: [],
  });
}

// ---------------------------------------------------------------------------
// Canonical Workout Index (>= 70% time-interval overlap + sport_family)
// ---------------------------------------------------------------------------

function overlapRatio(aStart, aEnd, bStart, bEnd) {
  const lo = Math.max(aStart, bStart);
  const hi = Math.min(aEnd, bEnd);
  const ov = Math.max(0, hi - lo);
  const minDur = Math.max(1, Math.min(aEnd - aStart, bEnd - bStart));
  return ov / minDur;
}

async function buildWorkoutIndex(device = 'default') {
  // Legacy clients asked for `default`/`unknown` before the MAC was known; the
  // band bucket is the only source of band workouts, so resolve it here.
  device = healthStore.resolveDevice('workouts', device);
  const hit = _ramIndex.get(device);
  if (hit && Date.now() - hit.at < RAM_TTL_MS) return hit.data;
  const idxPath = path.join(DERIVED_DIR, 'workout_index.json');
  const existing = readJson(idxPath, {
    schema_version: S.SCHEMA_VERSION,
    updated_at: null,
    workouts: {},
  });
  const workouts = { ...existing.workouts };

  // Projected read: never materialise 1 Hz tracks for the whole archive.
  const bandRows = healthStore.dedupeBy(
    healthStore.readAllProjected('workouts', device, ['track']),
    (r) => r.number || r.startTime
  );
  const stravaRes = await stravaStore.getActivities(new URLSearchParams('limit=500'));
  const stravaRows = stravaRes.activities || [];

  function findMatch(startS, endS, fam) {
    for (const w of Object.values(workouts)) {
      if (w.sport_family !== fam) continue;
      const ws = Math.floor(Date.parse(w.start_utc) / 1000);
      const we = Math.floor(Date.parse(w.end_utc) / 1000);
      if (overlapRatio(startS, endS, ws, we) >= 0.70) return w;
    }
    return null;
  }

  // 1. Ingest Strava workouts
  for (const a of stravaRows) {
    const startMs = Date.parse(a.start_date || '');
    if (!Number.isFinite(startMs)) continue;
    const startS = Math.floor(startMs / 1000);
    const durS = Math.max(60, Math.round(a.elapsed_time || a.moving_time || 60));
    const endS = startS + durS;
    const fam = sportFamily(a.sport_type || a.type);

    let entry =
      Object.values(workouts).find((w) => w.sources?.strava?.id === String(a.id)) ||
      findMatch(startS, endS, fam);

    if (!entry) {
      const cid = `w_${startS}_${fam}`;
      entry = {
        canonical_id: cid,
        sport_family: fam,
        sport_raw: a.sport_type || a.type || fam,
        local_date: localDateFromEpochS(startS),
        start_utc: new Date(startS * 1000).toISOString(),
        end_utc: new Date(endS * 1000).toISOString(),
        sources: {},
        field_provenance: {},
        merged_aliases: [],
        summary: {},
      };
      workouts[cid] = entry;
    }
    entry.sources.strava = {
      id: String(a.id),
      has_gps: Boolean(a.has_gps_stream),
      has_hr: Boolean(a.has_hr_stream || a.average_heartrate),
      has_cadence: a.average_cadence != null,
      gear_id: a.gear_id || null,
    };
    entry.field_provenance.title = 'strava';
    if (!entry.field_provenance.gps && a.has_gps_stream) entry.field_provenance.gps = 'strava';
    if (!entry.field_provenance.hr && a.average_heartrate) entry.field_provenance.hr = 'strava';
    entry.summary = {
      ...entry.summary,
      title: a.name || entry.summary.title || fam,
      distance_m: Math.round(a.distance || entry.summary.distance_m || 0),
      moving_s: Math.round(a.moving_time || entry.summary.moving_s || durS),
      elapsed_s: Math.round(a.elapsed_time || entry.summary.elapsed_s || durS),
      elev_gain_m: S.round(a.total_elevation_gain || 0, 1),
      avg_hr_bpm: a.average_heartrate != null ? S.round(a.average_heartrate, 1) : (entry.summary.avg_hr_bpm ?? null),
      max_hr_bpm: a.max_heartrate != null ? Math.round(a.max_heartrate) : (entry.summary.max_hr_bpm ?? null),
      avg_cadence_spm: a.average_cadence != null ? S.round(a.average_cadence < 115 ? a.average_cadence * 2 : a.average_cadence, 1) : (entry.summary.avg_cadence_spm ?? null),
      avg_pace_sec_per_km:
        a.distance > 100 && a.moving_time > 0
          ? S.round(a.moving_time / (a.distance / 1000), 1)
          : null,
    };
  }

  // 1b. Drop links to Strava activities that no longer exist. The index is
  // rebuilt from the previous one, so a `sources.strava.id` written before the
  // user deleted the run in Strava survives every rebuild and Run Detail keeps
  // rendering a badge that opens a dead activity. Removing the source before
  // the band pass also lets the band values (which the Strava pass shadows)
  // repopulate the summary below.
  const stravaSummaryKeys = [
    'title', 'distance_m', 'moving_s', 'elapsed_s', 'elev_gain_m',
    'avg_hr_bpm', 'max_hr_bpm', 'avg_cadence_spm', 'avg_pace_sec_per_km',
  ];
  const liveStrava = new Set(stravaRows.map((a) => String(a.id)));
  for (const [cid, w] of Object.entries(workouts)) {
    const sid = w.sources?.strava?.id;
    if (!sid || liveStrava.has(String(sid))) continue;
    delete w.sources.strava;
    for (const [k, v] of Object.entries(w.field_provenance || {})) {
      if (v === 'strava') delete w.field_provenance[k];
    }
    if (w.sources.band) {
      if (w.summary) for (const k of stravaSummaryKeys) delete w.summary[k];
    } else {
      delete workouts[cid];
    }
  }

  // 2. Ingest Band workouts
  for (const b of bandRows) {
    const startS = Number(b.startTime || 0);
    if (startS <= 0) continue;
    const durS = Math.max(60, Number(b.duration || 0));
    const endS = startS + durS;
    const fam = sportFamily(b.typeName || b.type);
    const bandId = `band_${startS}`;

    let entry =
      Object.values(workouts).find((w) => w.sources?.band?.id === bandId) ||
      findMatch(startS, endS, fam);

    if (!entry) {
      const cid = `w_${startS}_${fam}`;
      entry = {
        canonical_id: cid,
        sport_family: fam,
        sport_raw: b.typeName || String(b.type || fam),
        local_date: localDateFromEpochS(startS),
        start_utc: new Date(startS * 1000).toISOString(),
        end_utc: new Date(endS * 1000).toISOString(),
        sources: {},
        field_provenance: {},
        merged_aliases: [],
        summary: {},
      };
      workouts[cid] = entry;
    }
    // Tracks are stripped in the index; the summary still advertises whether
    // one exists (has_track flag is derived later from the raw record on demand).
    const hasTrack = b.has_track === true;
    // 17/08 tag 0x0C is a [min, max] HR pair, not [avg, max]: the old parser
    // surfaced its first byte as avgHeartRate, which is why a 6 km run reported
    // "avg HR 102" while the band's own minute samples read 174-191 bpm.
    // Legacy rows still carry that min in avgHeartRate, so accept both shapes.
    const rawMinHr = b.minHeartRate != null ? b.minHeartRate : b.avgHeartRate;
    const bandMinHr = rawMinHr != null && Number(rawMinHr) > 0 ? Number(rawMinHr) : null;
    const pointHrN = Number(b.hr_n || 0);
    const pointHrAvg = pointHrN > 0 ? Number(b.hr_sum) / pointHrN : null;
    const bandAvgHr =
      pointHrAvg != null
        ? pointHrAvg
        : b.minHeartRate != null && b.avgHeartRate != null
          ? Number(b.avgHeartRate)
          : null;
    const steps = Number(b.stepCount || 0);
    const derivedCadence =
      steps > 0 && durS > 0 ? S.round(steps / (durS / 60), 1) : null;
    entry.sources.band = {
      id: bandId,
      number: b.number,
      has_gps: hasTrack,
      has_hr: bandAvgHr != null || bandMinHr != null,
      has_cadence: derivedCadence != null,
      sample_hz: pointHrN > 0 ? 1 : null,
      hr_source: pointHrAvg != null ? 'track' : bandMinHr != null ? 'summary_minmax' : null,
    };
    if (hasTrack) entry.field_provenance.gps = 'band';
    if (bandAvgHr != null || bandMinHr != null) entry.field_provenance.hr = 'band';
    if (!entry.summary.title) entry.summary.title = b.typeName || fam;
    if (!entry.summary.distance_m && b.distance) entry.summary.distance_m = Math.round(b.distance);
    if (!entry.summary.moving_s) entry.summary.moving_s = durS;
    if (!entry.summary.elapsed_s) entry.summary.elapsed_s = durS;
    if (bandAvgHr != null) entry.summary.avg_hr_bpm = S.round(bandAvgHr, 1);
    // Earlier builds wrote the min HR into avg_hr_bpm. A persisted index keeps
    // that key forever, so drop it when no real average exists and Strava did
    // not supply one (a merged Strava entry keeps its own average).
    if (bandAvgHr == null && !entry.sources?.strava && entry.summary.avg_hr_bpm != null) {
      delete entry.summary.avg_hr_bpm;
    }
    if (bandMinHr != null) entry.summary.min_hr_bpm = Math.round(bandMinHr);
    if (b.maxHeartRate != null) entry.summary.max_hr_bpm = Math.round(Number(b.maxHeartRate));
    if (entry.summary.avg_cadence_spm == null && derivedCadence != null) {
      entry.summary.avg_cadence_spm = derivedCadence;
    }
    // Band-computed zone time (17/08 tags 0x50-0x5A). The band reports which
    // zone model it used by magnitude: s/km bounds exceed 300, bpm do not.
    if (Array.isArray(b.zoneBounds) && Array.isArray(b.zoneSeconds)) {
      const zoneSum = b.zoneSeconds.reduce((a, v) => a + Number(v), 0);
      entry.band_zones = {
        mode: b.zoneBounds.some((v) => Number(v) > 300) ? 'pace' : 'bpm',
        bounds: b.zoneBounds.map((v) => Number(v)),
        seconds: b.zoneSeconds.map((v) => Number(v)),
        // Zones 1-5 close before the slowest bound, so a slow run leaves a
        // large remainder. Report it explicitly instead of dropping it.
        below_z1_s: Math.max(0, durS - zoneSum),
        total_s: durS,
      };
    }
  }

  const out = {
    schema_version: S.SCHEMA_VERSION,
    updated_at: new Date().toISOString(),
    workouts,
  };
  writeJsonAtomic(idxPath, out);
  _ramIndex.set(device, { at: Date.now(), data: out });
  return out;
}

// ---------------------------------------------------------------------------
// Per-Run Deep-Dive Analytics (cached in derived/workouts/<id>.analytics.json)
// ---------------------------------------------------------------------------

async function analyzeRun(canonicalId, { force = false, device = 'default' } = {}) {
  const index = await buildWorkoutIndex(device);
  let entry = index.workouts[canonicalId];
  if (!entry) {
    // Allow lookup by raw Strava ID or alias
    const clean = String(canonicalId || '').replace(/^strava:/, '');
    entry = Object.values(index.workouts).find(
      (w) =>
        w.sources?.strava?.id === clean ||
        w.sources?.band?.id === clean ||
        (w.merged_aliases || []).includes(canonicalId)
    );
  }
  if (!entry) return null;

  const cid = entry.canonical_id;
  const profile = getProfile();
  const ann = getAnnotations().annotations[cid] || null;
  const weather = getWeatherMap().weather[cid] || null;

  // Track signature: length alone is not enough, the app re-uploads the same
  // track with extra streams (cadence/stride/speed) after a protocol fix.
  let trackSig = null;
  const bandNo = entry.sources?.band?.number;
  if (bandNo != null) {
    const t = healthStore.readWorkoutByNumber(device, bandNo)?.track;
    if (Array.isArray(t) && t.length) {
      let nCad = 0, nStride = 0, nGct = 0, nSpd = 0;
      for (const pt of t) {
        if (Number(pt.cadence) > 0) nCad++;
        if (Number(pt.stride_mm) > 0) nStride++;
        if (Number(pt.gct_ms) > 0) nGct++;
        if (Number(pt.spd ?? pt.speed) > 0) nSpd++;
      }
      trackSig = `${t.length}:${t[0]?.ts ?? 0}:${t[t.length - 1]?.ts ?? 0}:` +
        `${nCad}:${nStride}:${nGct}:${nSpd}`;
    }
  }

  const fp = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        sv: S.SCIENCE_VERSION,
        entry,
        ann,
        weather,
        profAt: profile.updated_at,
        trackSig,
      })
    )
    .digest('hex')
    .slice(0, 16);

  const cachePath = path.join(DERIVED_WORKOUTS_DIR, `${cid}.analytics.json`);
  if (!force) {
    const cached = readJson(cachePath, null);
    if (cached && cached.science_version === S.SCIENCE_VERSION && cached.input_fingerprint === `sha256:${fp}`) {
      return { analytics: cached, annotation: ann, weather };
    }
  }

  // Load streams (prefer Strava streams when present; Band track when present)
  let timeS = [];
  let distM = [];
  let altM = [];
  let altSource = 'band';
  let hrArr = [];
  let cadArr = [];
  let latlng = [];
  let velArr = [];
  const formPts = [];
  // Per-point running dynamics, aligned with timeS (null when absent).
  const gait = { stride: [], gct: [], vert: [], fore: [], mid: [], back: [] };

  if (entry.sources.strava?.id) {
    const det = await stravaStore.getActivityDetail(entry.sources.strava.id);
    if (det && det.streams) {
      timeS = det.streams.time || [];
      distM = det.streams.distance || [];
      altM = det.streams.altitude || [];
      hrArr = det.streams.heartrate || [];
      cadArr = det.streams.cadence || [];
      latlng = det.streams.latlng || [];
      velArr = det.streams.velocity_smooth || [];
    }
  }

  // Band-only workout: lazily load just this one record (tracks are not kept in
  // memory for the whole archive).
  if (!timeS.length && entry.sources?.band?.number != null) {
    const bw = healthStore.readWorkoutByNumber(device, entry.sources.band.number);
    if (bw && Array.isArray(bw.track) && bw.track.length > 1) {
      let cum = 0;
      for (let i = 0; i < bw.track.length; i++) {
        const p = bw.track[i] || {};
        const t = Number(p.timestampSec ?? p.ts ?? 0);
        const lat = p.lat;
        const lon = p.lon;
        if (i > 0 && lat != null && bw.track[i - 1].lat != null) {
          cum += S.haversineM(bw.track[i - 1].lat, bw.track[i - 1].lon, lat, lon);
        }
        timeS.push(t);
        distM.push(Number(p.distance ?? cum));
        altM.push(p.altitude ?? p.alt ?? null);
        hrArr.push(p.heartRate ?? p.hr ?? null);
        cadArr.push(p.cadence ?? null);
        latlng.push(lat != null && lon != null ? [lat, lon] : null);
        velArr.push(p.speed ?? null);
        gait.stride.push(p.stride_mm ?? null);
        gait.gct.push(p.gct_ms ?? null);
        gait.vert.push(p.vert_osc ?? null);
        gait.fore.push(p.fore_pct ?? null);
        gait.mid.push(p.mid_pct ?? null);
        gait.back.push(p.back_pct ?? null);
        // 17/0A running dynamics, when the band reported them.
        if (
          p.cadence != null ||
          p.stride_mm != null ||
          p.gct_ms != null ||
          p.vert_osc != null
        ) {
          formPts.push({
            cadence_spm: p.cadence ?? null,
            stride_mm: p.stride_mm ?? null,
            ground_contact_ms: p.gct_ms ?? null,
            vertical_oscillation_mm: p.vert_osc ?? null,
            fore_pct: p.fore_pct ?? null,
            mid_pct: p.mid_pct ?? null,
            back_pct: p.back_pct ?? null,
            impact: p.impact ?? null,
            eversion: p.eversion ?? null,
          });
        }
      }
    }

    // The band records no altitude for run workouts, so fill it from SRTM
    // terrain instead of inventing numbers. Source is recorded in summary.
    if (altM.length && altM.every((v) => v == null) && latlng.length) {
      try {
        const filled = await elevationFill.fillAlt(latlng);
        if (filled.some((v) => v != null)) {
          altM = filled;
          altSource = elevationFill.SOURCE;
        }
      } catch (e) {
        // Leave altM empty rather than fabricate a profile.
      }
    }
  }

  // The band's GPS blob stores only ts/lat/lon, so a track-sourced HR array is
  // all-null unless the 17/0A series was merged in at sync time. Fall back to
  // the band's own minute samples so HR, TRIMP and zones are real instead of
  // silently zero (that fallback is what made the 2026-12-08 run read 102 bpm
  // average with no HR line at all).
  let hrSource = null;
  if (hrArr.some((v) => Number(v) > 30 && Number(v) < 220)) {
    hrSource = entry.sources?.strava?.id ? 'strava' : 'band_track';
  } else if (timeS.length >= 2) {
    const joined = minuteHrSeries(timeS, device);
    if (joined) {
      hrArr = joined;
      hrSource = 'band_minute_samples';
    }
  }

  const elapsedS = entry.summary.elapsed_s || (timeS.length ? timeS[timeS.length - 1] - timeS[0] : 0);
  const movingS = entry.summary.moving_s || elapsedS;
  const totalDistM = entry.summary.distance_m || (distM.length ? distM[distM.length - 1] : 0);

  // Elevation & cadence-lock
  const elev = altM.length >= 2
    ? S.computeElevation(altM, 3.0)
    : { elev_gain_m: entry.summary.elev_gain_m || 0, elev_loss_m: 0, smoothed_alt: [] };
  const cadLock = S.detectCadenceLock(timeS, hrArr, cadArr);

  // Per-km splits straight from the measured time/distance stream. 17/0C
  // only carries a 17-byte summary, so it cannot supply per-km detail.
  const splits = S.kmSplits(timeS, distM, hrArr, elev.smoothed_alt, cadArr, 3.0);

  // Build aligned points for GAP, decoupling, and downsampled scrub_series
  const heatPenPct = weather?.heat_penalty_pct || 0;
  const heatMult = 1 + heatPenPct / 100;
  const pts = [];
  const dtSeries = [];
  const cleanHrSeries = [];

  const n = timeS.length;
  for (let i = 0; i < n; i++) {
    const dt = i > 0 ? Math.max(1, timeS[i] - timeS[i - 1]) : 1;
    const dd = i > 0 && distM.length === n ? Math.max(0, distM[i] - distM[i - 1]) : 0;
    const rawV = velArr[i] != null ? velArr[i] : dd / dt;
    const v = rawV > 10 ? 0 : rawV; // reject GPS teleport outliers > 10 m/s
    const dAlt = i > 0 && elev.smoothed_alt.length === n ? elev.smoothed_alt[i] - elev.smoothed_alt[i - 1] : 0;
    const grade = dd >= 2 ? S.clamp(dAlt / dd, -0.35, 0.35) : 0;
    const gMps = S.gapSpeed(v, grade);
    const hr = hrArr[i] ?? null;
    const susp = cadLock.suspect[i] === true;
    pts.push({
      t_s: Math.round(timeS[i]),
      dist_m: Math.round(distM[i] ?? 0),
      v_mps: v,
      gap_mps: gMps,
      hr_bpm: hr,
      alt_m: elev.smoothed_alt[i] != null ? S.round(elev.smoothed_alt[i], 1) : null,
      cadence_spm: cadArr[i] != null ? Math.round(cadArr[i] < 115 ? cadArr[i] * 2 : cadArr[i]) : null,
      // Running dynamics carried by 17/0A (null when the band omitted them).
      stride_mm: gait.stride[i] ?? null,
      gct_ms: gait.gct[i] ?? null,
      vert_osc_mm: gait.vert[i] ?? null,
      fore_pct: gait.fore[i] ?? null,
      mid_pct: gait.mid[i] ?? null,
      back_pct: gait.back[i] ?? null,
      hr_suspect: susp,
    });
    dtSeries.push(dt);
    cleanHrSeries.push(susp ? null : hr);
  }

  const movingPts = pts.filter((p) => p.v_mps >= 0.7);
  const avgSpeedMps = movingS > 0 ? totalDistM / movingS : 0;
  const avgGapMps = movingPts.length ? S.mean(movingPts.map((p) => p.gap_mps)) : avgSpeedMps;
  const avgGhapMps = avgGapMps * heatMult;

  const cleanHrs = cleanHrSeries.filter((v) => v != null && v > 40);
  const avgHr = cleanHrs.length ? S.mean(cleanHrs) : entry.summary.avg_hr_bpm;
  const maxHr = cleanHrs.length ? Math.max(...cleanHrs) : entry.summary.max_hr_bpm;

  // Load (TRIMP + sRPE + Seiler 3-Zone + 5-Zone)
  const hrMax = profile.hr.hr_max_bpm || 195;
  const rhr = profile.hr.rhr_fallback_bpm || 54;
  const lt1 = profile.hr.lt1_hr_bpm || Math.round(rhr + 0.68 * (hrMax - rhr));
  const lt2 = profile.hr.lt2_hr_bpm || Math.round(rhr + 0.85 * (hrMax - rhr));

  const trimp = S.computeTrimp({
    hrSeries: cleanHrSeries.length >= 2 ? cleanHrSeries : null,
    dtSeriesS: dtSeries,
    avgHr,
    durationS: elapsedS,
    hrMax,
    rhr,
    sex: profile.sex,
  });
  const srpeRaw = ann?.rpe != null ? S.round((elapsedS / 60) * ann.rpe, 1) : null;
  const srpeNorm = srpeRaw != null ? S.round(srpeRaw * (profile.load.srpe_to_trimp_factor || 0.3), 1) : null;
  const effectiveLoad = trimp != null ? trimp : (srpeNorm != null ? srpeNorm : S.round((movingS / 60) * 0.9, 1));
  const loadSource = trimp != null ? 'trimp' : (srpeNorm != null ? 'srpe' : 'duration_est');

  const seiler = { z1_easy: 0, z2_moderate: 0, z3_hard: 0 };
  const hr5 = [0, 0, 0, 0, 0];
  const hrrSpan = Math.max(40, hrMax - rhr);
  for (let i = 0; i < pts.length; i++) {
    const h = cleanHrSeries[i];
    if (h == null) continue;
    const dt = dtSeries[i];
    if (h < lt1) seiler.z1_easy += dt;
    else if (h < lt2) seiler.z2_moderate += dt;
    else seiler.z3_hard += dt;
    const pct = (h - rhr) / hrrSpan;
    const z = pct < 0.6 ? 0 : pct < 0.7 ? 1 : pct < 0.8 ? 2 : pct < 0.9 ? 3 : 4;
    hr5[z] += dt;
  }

  // Physiology: EF, Decoupling, Effective VO2max, VDOT Pacing Accuracy
  const efGap = avgGapMps > 0 && avgHr > 0 ? S.round((avgGapMps * 60) / avgHr, 3) : null;
  const efGhap = avgGhapMps > 0 && avgHr > 0 ? S.round((avgGhapMps * 60) / avgHr, 3) : null;
  const decoupling = S.computeDecoupling(pts);
  const usableForVo2 =
    entry.sport_family === 'run' &&
    movingS >= 1200 &&
    avgHr != null &&
    cadLock.cadence_lock_pct < 15 &&
    ann?.exclude_from_vo2max !== true;
  const effVo2 = usableForVo2
    ? S.effectiveVo2max(avgGhapMps, avgHr, hrMax, rhr, profile.vdot.correction_factor_k || 1.0)
    : null;
  const raceVdot =
    ann?.is_race_effort && totalDistM >= 1000 && elapsedS > 0
      ? S.round(S.vdotFromRace(totalDistM, elapsedS), 1)
      : null;

  let pacingAcc = null;
  if (ann?.planned_zone && profile.vdot.current_vdot && movingPts.length >= 10) {
    const tp = S.vdotTrainingPaces(profile.vdot.current_vdot, weather?.temp_c, weather?.rh_pct);
    const band = tp?.zones?.[ann.planned_zone]?.adjusted_sec_per_km;
    if (band) {
      let inZ = 0, fast = 0, slow = 0;
      for (const p of movingPts) {
        const pace = p.gap_mps > 0 ? 1000 / p.gap_mps : 999;
        if (pace < band[0]) fast++;
        else if (pace > band[1]) slow++;
        else inZ++;
      }
      const tot = Math.max(1, inZ + fast + slow);
      pacingAcc = {
        planned_zone: ann.planned_zone,
        target_ghap_range_sec_per_km: band,
        in_zone_pct: S.round((inZ / tot) * 100, 1),
        too_fast_pct: S.round((fast / tot) * 100, 1),
        too_slow_pct: S.round((slow / tot) * 100, 1),
      };
    }
  }

  // Downsampled scrub_series & GPS track_points (~180-220 points max)
  const bucketCount = Math.min(200, Math.max(1, pts.length));
  const step = pts.length > bucketCount ? pts.length / bucketCount : 1;
  const scrubPoints = [];
  const trackPoints = [];
  for (let b = 0; b < pts.length; b += step) {
    const idx = Math.floor(b);
    const p = pts[idx];
    const gapSec = p.gap_mps > 0.5 ? S.round(1000 / p.gap_mps, 1) : null;
    scrubPoints.push({
      t_s: p.t_s,
      dist_m: p.dist_m,
      pace_sec_per_km: p.v_mps > 0.5 ? S.round(1000 / p.v_mps, 1) : null,
      gap_sec_per_km: gapSec,
      hr_bpm: p.hr_bpm,
      alt_m: p.alt_m,
      cadence_spm: p.cadence_spm,
      stride_mm: p.stride_mm ?? null,
      gct_ms: p.gct_ms ?? null,
      vert_osc_mm: p.vert_osc_mm ?? null,
      fore_pct: p.fore_pct ?? null,
      mid_pct: p.mid_pct ?? null,
      back_pct: p.back_pct ?? null,
      hr_suspect: p.hr_suspect,
    });
    if (latlng[idx] && Array.isArray(latlng[idx]) && latlng[idx].length >= 2) {
      trackPoints.push([
        S.round(latlng[idx][0], 5),
        S.round(latlng[idx][1], 5),
        p.t_s,
        p.dist_m,
        gapSec,
        p.hr_bpm != null ? Math.round(p.hr_bpm) : null,
      ]);
    }
  }

  // Route signature (quantized start tile + bbox)
  let routeSig = null;
  if (latlng.length >= 2) {
    let minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
    for (const [la, lo] of latlng) {
      if (la < minLat) minLat = la;
      if (la > maxLat) maxLat = la;
      if (lo < minLon) minLon = lo;
      if (lo > maxLon) maxLon = lo;
    }
    const sLat = S.round(latlng[0][0], 3);
    const sLon = S.round(latlng[0][1], 3);
    routeSig = {
      start_lat: sLat,
      start_lon: sLon,
      start_tile: `${sLat}_${sLon}`,
      bbox: [S.round(minLat, 3), S.round(minLon, 3), S.round(maxLat, 3), S.round(maxLon, 3)],
      cluster_id: `${sLat}_${sLon}_${Math.round(totalDistM / 500) * 500}m`,
    };
  }

  const result = {
    schema_version: S.SCHEMA_VERSION,
    science_version: S.SCIENCE_VERSION,
    canonical_id: cid,
    computed_at: new Date().toISOString(),
    input_fingerprint: `sha256:${fp}`,
    sport_family: entry.sport_family,
    local_date: entry.local_date,
    quality: {
      gps_points_raw: n,
      gps_outliers_removed: pts.filter((p) => p.v_mps === 0).length,
      hr_coverage_pct: n ? S.round((cleanHrs.length / n) * 100, 1) : 0,
      hr_source: hrSource,
      cadence_lock_s: cadLock.cadence_lock_s,
      cadence_lock_pct: cadLock.cadence_lock_pct,
      cadence_lock_windows_s: cadLock.windows,
      usable_for_vo2max: usableForVo2,
      usable_for_decoupling: decoupling.eligible,
      exclusion_reasons: usableForVo2 ? [] : ['insufficient_duration_or_hr'],
    },
    summary: {
      title: entry.summary.title,
      distance_m: totalDistM,
      moving_s: movingS,
      elapsed_s: elapsedS,
      elev_gain_m: elev.elev_gain_m,
      elev_source: elev.elev_gain_m > 0 ? altSource : null,
      elev_loss_m: elev.elev_loss_m,
      avg_speed_mps: S.round(avgSpeedMps, 3),
      avg_pace_sec_per_km: avgSpeedMps > 0 ? S.round(1000 / avgSpeedMps, 1) : null,
      avg_gap_mps: S.round(avgGapMps, 3),
      avg_gap_sec_per_km: avgGapMps > 0 ? S.round(1000 / avgGapMps, 1) : null,
      avg_ghap_mps: S.round(avgGhapMps, 3),
      avg_ghap_sec_per_km: avgGhapMps > 0 ? S.round(1000 / avgGhapMps, 1) : null,
      avg_hr_bpm: avgHr != null ? S.round(avgHr, 1) : null,
      max_hr_bpm: maxHr != null ? Math.round(maxHr) : null,
      avg_hrr_pct: avgHr != null ? S.round(((avgHr - rhr) / hrrSpan) * 100, 1) : null,
      avg_cadence_spm: entry.summary.avg_cadence_spm ?? null,
      band_zones: entry.band_zones || null,
      splits,
    },
    load: {
      trimp,
      srpe_raw: srpeRaw,
      srpe_normalized_trimp: srpeNorm,
      effective_load: effectiveLoad,
      load_source: loadSource,
      seiler_zones_s: seiler,
      hr_zones_5_s: hr5,
    },
    physiology: {
      efficiency_factor_gap: efGap,
      efficiency_factor_ghap: efGhap,
      decoupling,
      vdot_race_equiv: raceVdot,
      effective_vo2max_raw: effVo2 ? effVo2.raw : null,
      effective_vo2max_calibrated: effVo2 ? effVo2.calibrated : null,
      vdot_pacing_accuracy: pacingAcc,
    },
    best_efforts: S.scanBestEfforts(timeS, distM, {
      vdot: profile.vdot.current_vdot || 31,
      isRaceEffort: Boolean(ann?.is_race_effort),
    }),
    route_signature: routeSig,
    form: S.summariseForm(formPts, entry.sport_family),
    efficiency: S.runningEfficiency({
      ghapMps: avgGhapMps,
      avgHr: avgHr,
      hrMax: profile.hr.hr_max_bpm || 195,
      rhr: profile.hr.rhr_fallback_bpm || 54,
      vo2maxEstimate:
        entry.sport_family === 'run' && avgGhapMps > 0 && avgHr != null
          ? (S.effectiveVo2max(
              avgGhapMps,
              avgHr,
              profile.hr.hr_max_bpm || 195,
              profile.hr.rhr_fallback_bpm || 54,
              profile.vdot.correction_factor_k || 1.0
            ) || {}).calibrated ?? null
          : null,
      firstHalfEf: decoupling.ef_first_half,
      secondHalfEf: decoupling.ef_second_half,
    }),
    provenance: {
      form: S.citation('running_economy'),
      efficiency: S.citation('efficiency_factor'),
      gap: S.citation('gap'),
      trimp: S.citation('trimp'),
      decoupling: S.citation('decoupling'),
      readiness: S.citation('readiness'),
    },
    track_points: trackPoints,
    scrub_series: {
      bucket_s: pts.length > 1 ? Math.max(10, Math.ceil(elapsedS / bucketCount)) : 0,
      points: scrubPoints,
    },
  };

  writeJsonAtomic(cachePath, result);
  return { analytics: result, annotation: ann, weather };
}

// ---------------------------------------------------------------------------
// Dense Daily Rollup (derived/daily_rollup.json)
// ---------------------------------------------------------------------------

async function buildDailyRollup(device = 'default') {
  const hit = _ramRollup.get(device);
  if (hit && Date.now() - hit.at < RAM_TTL_MS) return hit.data;
  const index = await buildWorkoutIndex(device);
  const profile = getProfile();
  const anns = getAnnotations().annotations;
  const weatherMap = getWeatherMap().weather;
  const stravaStats = await stravaStore.getStats();

  // Calibrate VDOT from best 5K / 10K / HM Strava PR if athlete_profile hasn't been manually calibrated
  let currentVdot = profile.vdot.current_vdot || 30.8;
  const prs = stravaStats.best_efforts_pr || [];
  const pr5k = prs.find((p) => p.name === '5K' || p.name === '5k');
  const pr10k = prs.find((p) => p.name === '10K' || p.name === '10k');
  const prHm = prs.find((p) => p.name === 'Half-Marathon');
  const vdotCands = [
    pr5k ? S.vdotFromRace(5000, pr5k.elapsed_time) : null,
    pr10k ? S.vdotFromRace(10000, pr10k.elapsed_time) : null,
    prHm ? S.vdotFromRace(21097.5, prHm.elapsed_time) : null,
  ].filter(Boolean);
  if (vdotCands.length && !profile.vdot.calibrated_from_id) {
    currentVdot = S.round(Math.max(...vdotCands), 1);
  }

  // Group workouts by local_date
  const workoutsByDay = new Map();
  const allWorkouts = Object.values(index.workouts).sort((a, b) =>
    a.start_utc.localeCompare(b.start_utc)
  );
  for (const w of allWorkouts) {
    const arr = workoutsByDay.get(w.local_date) || [];
    arr.push(w);
    workoutsByDay.set(w.local_date, arr);
  }

  // Group Band samples, sleep stages & HRV records by local_date
  const samples = healthStore.dedupeBy(healthStore.readAll('samples', device), (r) => r.ts);
  const totals = healthStore.dedupeBy(healthStore.readAll('totals', device), (r) => r.day);
  const stages = healthStore.dedupeBy(healthStore.readAll('sleep_stages', device), (r) => r.ts);
  const hrvRows = healthStore.dedupeBy(healthStore.readAll('hrv', device), (r) => r.ts);
  const hrvByDay = new Map();
  for (const h of hrvRows) {
    if (h.ln_rmssd != null && Number.isFinite(Number(h.ln_rmssd))) {
      hrvByDay.set(localDateFromEpochS(h.ts), Number(h.ln_rmssd));
    }
  }

  const stepsByDay = new Map();
  const sampleHrsByDay = new Map();
  const bandRhrByDay = new Map();
  const spo2MinByDay = new Map();
  for (const s of samples) {
    const d = localDateFromEpochS(s.ts);
    stepsByDay.set(d, (stepsByDay.get(d) || 0) + (s.steps || 0));
    if (s.hr > 35 && s.hr < 220) {
      const a = sampleHrsByDay.get(d) || [];
      a.push({ ts: s.ts, hr: s.hr });
      sampleHrsByDay.set(d, a);
    }
    if (s.rhr > 0) {
      const a = bandRhrByDay.get(d) || [];
      a.push(s.rhr);
      bandRhrByDay.set(d, a);
    }
    if (s.spo2 > 70 && s.spo2 <= 100) {
      const cur = spo2MinByDay.get(d);
      if (cur == null || s.spo2 < cur) spo2MinByDay.set(d, s.spo2);
    }
  }
  for (const t of totals) {
    if (t.day && (t.steps || 0) > (stepsByDay.get(t.day) || 0)) {
      stepsByDay.set(t.day, t.steps);
    }
  }

  // A night is a contiguous run of stage minutes; the calendar date of its
  // LAST minute (the wake-up morning, local time) names it. Grouping by the
  // date of each minute split every night at midnight and merged two nights
  // into one bucket (2026-12-07 showed 329 minutes built from the 12-06 night).
  const NIGHT_GAP_S = 90 * 60;
  const sortedStages = [...stages].sort((a, b) => a.ts - b.ts);
  const sleepByDay = new Map();
  const sleepVecByDay = new Map();
  const nights = [];
  for (const st of sortedStages) {
    const last = nights[nights.length - 1];
    if (last && st.ts - last.endTs <= NIGHT_GAP_S) {
      last.endTs = st.ts;
      last.rows.push(st);
    } else {
      nights.push({ startTs: st.ts, endTs: st.ts, rows: [st] });
    }
  }
  const STAGE_BY_STATUS = { 1: 'light', 2: 'rem', 3: 'deep', 4: 'awake', 5: 'light' };
  for (const night of nights) {
    const d = localDateFromEpochS(night.endTs + 60);
    const rec = sleepByDay.get(d) || { deep: 0, light: 0, rem: 0, awake: 0 };
    for (const st of night.rows) {
      const name = STAGE_BY_STATUS[Number(st.status)] || st.name;
      if (name === "deep") rec.deep++;
      else if (name === "light") rec.light++;
      else if (name === "rem") rec.rem++;
      else if (name === "awake") rec.awake++;
      const vec = sleepVecByDay.get(d) || new Uint8Array(1440);
      const minOfDay = Math.floor((((st.ts + TZ_OFFSET_S) % 86400) + 86400) % 86400 / 60);
      vec[minOfDay] = name === "awake" ? 0 : 1;
      sleepVecByDay.set(d, vec);
    }
    sleepByDay.set(d, rec);
  }

  // Nocturnal RHR must see sleep-window samples only. Feeding a whole
  // calendar day mixed awake readings into the rolling minimum.
  const nightHrByDay = new Map();
  {
    const allHr = [...sampleHrsByDay.values()].flat().sort((a, b) => a.ts - b.ts);
    for (const night of nights) {
      const d = localDateFromEpochS(night.endTs + 60);
      nightHrByDay.set(
        d,
        allHr.filter((x) => x.ts >= night.startTs - 300 && x.ts <= night.endTs + 300),
      );
    }
  }

  // Determine dense date range (up to 365 days ending today MYT)
  const todayStr = localDateFromEpochS(Math.floor(Date.now() / 1000));
  const allDates = [
    ...workoutsByDay.keys(),
    ...stepsByDay.keys(),
    ...sleepByDay.keys(),
    todayStr,
  ].sort();
  const firstDate = allDates[0] || todayStr;
  const startMs = Date.parse(`${firstDate}T00:00:00Z`);
  const endMs = Date.parse(`${todayStr}T00:00:00Z`);

  const denseDates = [];
  for (let ms = startMs; ms <= endMs; ms += 86400000) {
    denseDates.push(new Date(ms).toISOString().slice(0, 10));
  }

  // First pass: per-day loads + run volumes
  const hrMax = profile.hr.hr_max_bpm || 195;
  const rhrFallback = profile.hr.rhr_fallback_bpm || 54;
  const lt1 = profile.hr.lt1_hr_bpm || Math.round(rhrFallback + 0.68 * (hrMax - rhrFallback));
  const lt2 = profile.hr.lt2_hr_bpm || Math.round(rhrFallback + 0.85 * (hrMax - rhrFallback));

  const dayInputs = [];
  const dayRecords = [];

  for (const date of denseDates) {
    const ws = workoutsByDay.get(date) || [];
    let runDistM = 0;
    let runMovS = 0;
    let otherDurS = 0;
    let runLoad = 0;
    let otherLoad = 0;
    let maxSingleRunM = 0;
    let elevGainM = 0;
    let elevLossM = 0;
    let heatWeightedPenalty = 0;
    const seiler = { z1_easy: 0, z2_moderate: 0, z3_hard: 0 };
    const effVo2s = [];

    for (const w of ws) {
      const ann = anns[w.canonical_id];
      const wx = weatherMap[w.canonical_id];
      const durS = w.summary.elapsed_s || w.summary.moving_s || 0;
      const movS = w.summary.moving_s || durS;
      const dist = w.summary.distance_m || 0;
      const avgHr = w.summary.avg_hr_bpm ?? cachedAnalyticsAvgHr(w.canonical_id);

      const trimp = S.computeTrimp({
        avgHr,
        durationS: durS,
        hrMax,
        rhr: rhrFallback,
        sex: profile.sex,
      });
      const srpeNorm =
        ann?.rpe != null ? (durS / 60) * ann.rpe * (profile.load.srpe_to_trimp_factor || 0.3) : null;
      const load = trimp != null ? trimp : (srpeNorm != null ? srpeNorm : (movS / 60) * 0.85);

      if (w.sport_family === 'run') {
        runDistM += dist;
        runMovS += movS;
        runLoad += load;
        if (dist > maxSingleRunM) maxSingleRunM = dist;
        const wxHeat = wx?.heat_penalty_pct || 0;
        elevGainM += w.summary.elev_gain_m || 0;
        elevLossM += w.summary.elev_loss_m || 0;
        heatWeightedPenalty += wxHeat * Math.max(1, dist);
        if (avgHr != null) {
          if (avgHr < lt1) seiler.z1_easy += movS;
          else if (avgHr < lt2) seiler.z2_moderate += movS;
          else seiler.z3_hard += movS;
          if (movS >= 1200) {
            const hm = 1 + (wx?.heat_penalty_pct || 0) / 100;
            const ghap = (dist / movS) * hm;
            const vo2 = S.effectiveVo2max(ghap, avgHr, hrMax, rhrFallback, profile.vdot.correction_factor_k || 1.0);
            if (vo2) effVo2s.push(vo2.calibrated);
          }
        }
      } else {
        otherDurS += movS;
        otherLoad += load;
      }
    }

    dayInputs.push({
      date,
      run_load: S.round(runLoad, 1),
      total_load: S.round(runLoad + otherLoad, 1),
    });
    dayRecords.push({
      date,
      ws,
      runDistM,
      runMovS,
      otherDurS,
      runLoad: S.round(runLoad, 1),
      otherLoad: S.round(otherLoad, 1),
      maxSingleRunM,
      elevGainM,
      elevLossM,
      heatPenaltyPct: runDistM > 0 ? heatWeightedPenalty / runDistM : 0,
      seiler,
      effVo2s,
    });
  }

  const pmcSeries = S.computePmcSeries(
    dayInputs,
    profile.load.ctl_days || 42,
    profile.load.atl_days || 7
  );

  // Second pass: assemble dense days with 182d/70d shape, 60d SWC RHR, 14d SRI, Plews HRV, Readiness
  const days = [];
  const rhrHistory = [];
  const lnRmssdHistory = [];

  for (let i = 0; i < dayRecords.length; i++) {
    const r = dayRecords[i];
    const pmc = pmcSeries[i];

    // 182d weekly run km & 70d long-run weighted km
    let sum182M = 0;
    const lo182 = Math.max(0, i - 181);
    for (let k = lo182; k <= i; k++) sum182M += dayRecords[k].runDistM;
    const weeks182 = Math.max(1, (i - lo182 + 1) / 7);
    const weeklyKm182 = S.round(sum182M / 1000 / weeks182, 1);

    const longRuns70 = [];
    for (let k = Math.max(0, i - 69); k <= i; k++) {
      if (dayRecords[k].maxSingleRunM >= 5000) longRuns70.push(dayRecords[k].maxSingleRunM / 1000);
    }
    longRuns70.sort((a, b) => b - a);
    const topLongs = longRuns70.slice(0, 6);
    const longKm70 = topLongs.length ? S.round(S.mean(topLongs), 1) : 0;

    // 30d Effective VO2max rolling mean
    const vo2Win = [];
    for (let k = Math.max(0, i - 29); k <= i; k++) vo2Win.push(...dayRecords[k].effVo2s);
    const effVo230d = vo2Win.length ? S.round(S.mean(vo2Win), 1) : null;

    const shape = S.computeMarathonShape(currentVdot, weeklyKm182, longKm70);
    // [PEER] Daniels VDOT equivalents + Riegel cross-check (science.predictRaces).
    const raceSet = S.predictRaces({ vdot: currentVdot });
    const predictions = {
      '5k': raceSet.times['5k'].seconds,
      '10k': raceSet.times['10k'].seconds,
      '15k': raceSet.times['15k'].seconds,
      hm: raceSet.times.hm.seconds,
      fm: raceSet.times.m.seconds,
    };
    const predictionsDetail = raceSet.times;

    // Sleep & Nocturnal RHR (null when unworn!)
    const sl = sleepByDay.get(r.date) || null;
    // One canonical resting HR: the nocturnal minimum when the night is dense
    // enough to trust, else the band's own daily value. Readiness and risk must
    // never disagree about what 'resting HR' means.
    const nocRhrRaw = S.nocturnalRhr(nightHrByDay.get(r.date) || []);
    const bandRhrVals = bandRhrByDay.get(r.date) || [];
    const bandRhr = bandRhrVals.length ? S.round(S.mean(bandRhrVals), 1) : null;
    const nocRhr = nocRhrRaw ?? bandRhr;
    const rhrSource = nocRhrRaw != null ? 'nocturnal' : nocRhr != null ? 'band_daily' : null;
    const rhrWin60 = rhrHistory.slice(-60);
    const rhrMean60 = rhrWin60.length >= 3 ? S.round(S.mean(rhrWin60), 1) : null;
    const rhrSd60 = rhrWin60.length >= 5 ? S.round(S.stddev(rhrWin60), 2) : null;
    if (nocRhr != null) rhrHistory.push(nocRhr);

    let sleepObj = null;
    if (sl) {
      const tst = sl.deep + sl.light + sl.rem;
      const tib = tst + sl.awake;
      const vecWin = [];
      for (let k = Math.max(0, i - 13); k <= i; k++) {
        vecWin.push(sleepVecByDay.get(dayRecords[k].date) || null);
      }
      const sri = S.sleepRegularityIndex(vecWin);
      sleepObj = {
        tst_min: tst,
        tib_min: tib,
        efficiency_pct: tib > 0 ? S.round((tst / tib) * 100, 1) : null,
        waso_min: sl.awake,
        stages_min: sl,
        sri_14d: sri,
      };
    }

    const lnToday = hrvByDay.has(r.date) ? hrvByDay.get(r.date) : null;
    if (lnToday != null) lnRmssdHistory.push(lnToday);
    const hrvStat = lnToday != null
      ? S.plewsHrvStatus(lnRmssdHistory)
      : { ln_rmssd: null, ln_rmssd_7d: null, cv_7d_pct: null, mean_60d: null, sd_60d: null, swc_status: null };

    const rdy = S.computeReadiness({
      rhr: nocRhr,
      rhrMean60,
      rhrSd60,
      tstMin: sleepObj ? sleepObj.tst_min : null,
      sri14d: sleepObj ? sleepObj.sri_14d : null,
      tsb: pmc.total_tsb,
      monotony7d: pmc.monotony_7d,
      monotonyFlag: pmc.monotony_flag,
      lnRmssd: hrvStat.ln_rmssd,
      lnRmssdMean60: hrvStat.mean_60d,
      lnRmssdSd60: hrvStat.sd_60d,
    });

    days.push({
      date: r.date,
      workout_ids: r.ws.map((w) => w.canonical_id),
      activity: {
        steps: stepsByDay.has(r.date) ? stepsByDay.get(r.date) : null,
        run_distance_m: r.runDistM,
        run_moving_s: r.runMovS,
        other_duration_s: r.otherDurS,
        elev_gain_m: S.round(r.elevGainM, 1),
        elev_loss_m: S.round(r.elevLossM, 1),
        elev_equivalent_m: S.round(
          S.heatEquivalentAscent(r.elevGainM, r.heatPenaltyPct), 1),
        heat_penalty_pct: S.round(r.heatPenaltyPct, 1),
      },
      load: {
        run_trimp: r.runLoad,
        other_load_trimp_equiv: r.otherLoad,
        total_load: S.round(r.runLoad + r.otherLoad, 1),
        seiler_zones_s: r.seiler,
      },
      pmc,
      fitness: {
        effective_vo2max_30d: effVo230d,
        vdot_current: currentVdot,
        weekly_run_km_182d_avg: weeklyKm182,
        long_run_km_70d_weighted: longKm70,
        marathon_shape_pct: shape.marathon_shape_pct,
        hm_shape_pct: shape.hm_shape_pct,
        predictions_s: predictions,
        predictions_detail: predictionsDetail,
      },
      recovery: {
        bmi: S.computeBmi(profile.weight_kg, profile.height_cm),
        nocturnal_rhr_bpm: nocRhr,
        rhr_source: rhrSource,
        rhr_60d_mean: rhrMean60,
        rhr_60d_sd: rhrSd60,
        rhr_z_score: rdy.rhr_z_score,
        rhr_swc_status: rdy.rhr_swc_status,
        spo2_nocturnal_min_pct: spo2MinByDay.get(r.date) ?? null,
        hrv: {
          ln_rmssd: hrvStat.ln_rmssd,
          ln_rmssd_7d: hrvStat.ln_rmssd_7d,
          cv_7d_pct: hrvStat.cv_7d_pct,
          swc_status: hrvStat.swc_status,
        },
        sleep: sleepObj,
      },
      readiness: rdy.readiness,
    });
  }

  const rollup = {
    schema_version: S.SCHEMA_VERSION,
    science_version: S.SCIENCE_VERSION,
    timezone: profile.timezone,
    generated_at: new Date().toISOString(),
    days,
  };
  writeJsonAtomic(path.join(DERIVED_DIR, 'daily_rollup.json'), rollup);
  _ramRollup.set(device, { at: Date.now(), data: rollup });
  return rollup;
}

function summarizeTid(days, nDays) {
  const slice = days.slice(-nDays);
  const sum = { z1_easy: 0, z2_moderate: 0, z3_hard: 0 };
  for (const d of slice) {
    sum.z1_easy += d.load.seiler_zones_s.z1_easy || 0;
    sum.z2_moderate += d.load.seiler_zones_s.z2_moderate || 0;
    sum.z3_hard += d.load.seiler_zones_s.z3_hard || 0;
  }
  const tot = sum.z1_easy + sum.z2_moderate + sum.z3_hard;
  return {
    seconds: sum,
    pct: tot > 0
      ? {
          z1_easy: S.round((sum.z1_easy / tot) * 100, 1),
          z2_moderate: S.round((sum.z2_moderate / tot) * 100, 1),
          z3_hard: S.round((sum.z3_hard / tot) * 100, 1),
        }
      : { z1_easy: null, z2_moderate: null, z3_hard: null },
  };
}

async function getPmcResponse(days = 90, device = 'default') {
  const rollup = await buildDailyRollup(device);
  const n = S.clamp(Number(days || 90), 7, 365);
  const series = rollup.days.slice(-n);
  return {
    schema_version: S.SCHEMA_VERSION,
    science_version: S.SCIENCE_VERSION,
    athlete: getProfile(),
    latest_day: series[series.length - 1] || null,
    series,
    tid_windows: {
      '7d': summarizeTid(rollup.days, 7),
      '30d': summarizeTid(rollup.days, 30),
      '90d': summarizeTid(rollup.days, 90),
    },
  };
}

async function getShoesWithMileage(device = 'default') {
  const index = await buildWorkoutIndex(device);
  const anns = getAnnotations().annotations;
  const raw = getShoesRaw();
  const stravaStats = await stravaStore.getStats();

  // Merge Strava gear into shoes list if not already present
  const shoes = raw.shoes.map((s) => ({ ...s }));
  for (const g of stravaStats.gear || []) {
    if (!shoes.some((s) => s.strava_gear_id === g.id)) {
      shoes.push({
        shoe_id: g.id,
        name: g.name,
        strava_gear_id: g.id,
        role: 'daily_trainer',
        initial_distance_m: 0,
        max_distance_m: 700000,
        active: true,
        is_default_for_run: Boolean(g.primary_gear),
        retired_at: null,
      });
    }
  }

  // Sum mileage dynamically from workout_index + workout_annotations overrides
  const distByShoe = new Map();
  for (const w of Object.values(index.workouts)) {
    const ann = anns[w.canonical_id];
    const sid = ann?.shoe_id || w.sources?.strava?.gear_id || null;
    if (!sid) continue;
    distByShoe.set(sid, (distByShoe.get(sid) || 0) + (w.summary.distance_m || 0));
  }

  return {
    schema_version: S.SCHEMA_VERSION,
    shoes: shoes.map((s) => {
      const logged =
        (distByShoe.get(s.shoe_id) || 0) +
        (s.strava_gear_id && s.strava_gear_id !== s.shoe_id ? distByShoe.get(s.strava_gear_id) || 0 : 0);
      return {
        ...s,
        logged_distance_m: Math.round((s.initial_distance_m || 0) + logged),
      };
    }),
  };
}

/** Optional one-shot Open-Meteo Archive backfill for workouts missing weather. */
function fetchOpenMeteoHour(lat, lon, isoDate, hourUtc) {
  return new Promise((resolve) => {
    const url =
      `https://archive-api.open-meteo.com/v1/archive?latitude=${lat}&longitude=${lon}` +
      `&start_date=${isoDate}&end_date=${isoDate}&hourly=temperature_2m,relative_humidity_2m,wind_speed_10m&timezone=UTC`;
    https.get(url, (res) => {
      if (res.statusCode !== 200) { res.resume(); return resolve(null); }
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          const h = j.hourly || {};
          const idx = S.clamp(hourUtc, 0, (h.temperature_2m || []).length - 1);
          const temp = h.temperature_2m?.[idx];
          const rh = h.relative_humidity_2m?.[idx];
          const wind = h.wind_speed_10m?.[idx];
          if (temp == null || rh == null) return resolve(null);
          resolve({ temp_c: temp, rh_pct: rh, wind_mps: wind != null ? wind / 3.6 : null });
        } catch (_) {
          resolve(null);
        }
      });
    }).on('error', () => resolve(null));
  });
}

module.exports = {
  getProfile,
  patchProfile,
  getAnnotations,
  saveAnnotation,
  getWeatherMap,
  saveWeatherForWorkout,
  buildWorkoutIndex,
  analyzeRun,
  buildDailyRollup,
  getPmcResponse,
  invalidateRamCache,
  getShoesWithMileage,
  fetchOpenMeteoHour,
  minuteHrSeries,
};
