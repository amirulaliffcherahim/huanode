/**
 * Read-only Strava sport history store for huanode.
 *
 * Primary source: PostgreSQL (configurable via STRAVA_PG_* env vars).
 * Fallback source: STRAVA_JSON (exported snapshot, zero tokens).
 *
 * Security: NEVER queries or exposes `strava_tokens` or `mcp_tokens`.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const PG_HOST = process.env.STRAVA_PG_HOST || '127.0.0.1';
const PG_PORT = Number(process.env.STRAVA_PG_PORT || 5433);
const PG_DB = process.env.STRAVA_PG_DB || 'strava';
const PG_USER = process.env.STRAVA_PG_USER || process.env.USER || 'postgres';
const STRAVA_JSON = process.env.STRAVA_JSON || path.resolve(__dirname, '..', 'strava-data.json');
const SYNC_SCRIPT = process.env.STRAVA_SYNC_SCRIPT || '';

let pgPool = null;
let pgTried = false;

function getPool() {
  if (pgTried) return pgPool;
  pgTried = true;
  const candidates = [
    process.env.PG_MODULE,
    'pg',
  ].filter(Boolean);
  for (const mod of candidates) {
    try {
      const { Pool } = require(mod);
      pgPool = new Pool({
        host: PG_HOST,
        port: PG_PORT,
        database: PG_DB,
        user: PG_USER,
        max: 4,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 4000,
      });
      pgPool.on('error', () => {});
      return pgPool;
    } catch (_) {}
  }
  return null;
}

// ---------- JSON fallback cache ----------
let jsonCache = { mtimeMs: 0, data: null };

function loadJsonFallback() {
  if (!fs.existsSync(STRAVA_JSON)) return null;
  const st = fs.statSync(STRAVA_JSON);
  if (jsonCache.data && jsonCache.mtimeMs === st.mtimeMs) return jsonCache.data;
  const parsed = JSON.parse(fs.readFileSync(STRAVA_JSON, 'utf8'));
  jsonCache = { mtimeMs: st.mtimeMs, data: parsed };
  return parsed;
}

function summarizeActivity(a) {
  return {
    id: String(a.id),
    source: 'strava',
    name: a.name || a.sport_type || a.type || 'Workout',
    sport_type: a.sport_type || a.type || 'Run',
    type: a.type || a.sport_type || 'Run',
    start_date: a.start_date,
    start_date_local: a.start_date_local || a.start_date,
    distance: Number(a.distance || 0),
    moving_time: Number(a.moving_time || 0),
    elapsed_time: Number(a.elapsed_time || 0),
    total_elevation_gain: Number(a.total_elevation_gain || 0),
    average_speed: a.average_speed != null ? Number(a.average_speed) : null,
    max_speed: a.max_speed != null ? Number(a.max_speed) : null,
    average_heartrate: a.average_heartrate != null ? Number(a.average_heartrate) : (a.stream_hr_avg != null ? Number(a.stream_hr_avg) : null),
    max_heartrate: a.max_heartrate != null ? Number(a.max_heartrate) : (a.stream_hr_max != null ? Number(a.stream_hr_max) : null),
    average_cadence: a.average_cadence != null ? Number(a.average_cadence) : (a.stream_cadence_avg != null ? Number(a.stream_cadence_avg) : null),
    calories: a.calories != null ? Number(a.calories) : null,
    device_name: a.device_name || null,
    gear_id: a.gear_id || null,
    pr_count: Number(a.pr_count || 0),
    achievement_count: Number(a.achievement_count || 0),
    has_gps_stream: Boolean(a.has_gps_stream || a.map_polyline),
    has_hr_stream: Boolean(a.has_hr_stream || a.has_heartrate),
    map_polyline: a.map_polyline || null,
  };
}

function pickBestEffortsPr(efforts) {
  const bestByName = new Map();
  for (const e of efforts || []) {
    const name = e.name;
    const elapsed = Number(e.elapsed_time || 0);
    if (!name || elapsed <= 0) continue;
    const prev = bestByName.get(name);
    if (!prev || elapsed < prev.elapsed_time) {
      bestByName.set(name, {
        name,
        distance_m: Number(e.distance_m || 0),
        elapsed_time: elapsed,
        moving_time: Number(e.moving_time || elapsed),
        start_date: e.start_date || null,
        pr_rank: e.pr_rank != null ? Number(e.pr_rank) : null,
        activity_id: String(e.activity_id),
      });
    }
  }
  return Array.from(bestByName.values()).sort((a, b) => a.distance_m - b.distance_m);
}

// ---------- Public async handlers ----------

async function getStats() {
  const pool = getPool();
  if (pool) {
    try {
      const [ath, st, gear, eff, cnt] = await Promise.all([
        pool.query('SELECT id, username, firstname, lastname, city, state, country, sex, weight, fetched_at FROM athlete LIMIT 1'),
        pool.query('SELECT athlete_id, raw, fetched_at FROM athlete_stats LIMIT 1'),
        pool.query('SELECT id, name, brand_name, model_name, primary_gear, distance, activity_type FROM gear ORDER BY distance DESC'),
        pool.query('SELECT activity_id, name, distance_m, elapsed_time, moving_time, start_date, pr_rank FROM best_efforts WHERE elapsed_time > 0'),
        pool.query('SELECT COUNT(*)::int AS activities FROM activities'),
      ]);
      const athlete = ath.rows[0] || null;
      const statsRow = st.rows[0] || null;
      return {
        source: 'postgres',
        athlete,
        stats: statsRow ? statsRow.raw : {},
        fetched_at: statsRow ? statsRow.fetched_at : null,
        gear: gear.rows,
        best_efforts_pr: pickBestEffortsPr(eff.rows),
        counts: {
          activities: cnt.rows[0]?.activities || 0,
          best_efforts: eff.rows.length,
          gear: gear.rows.length,
        },
      };
    } catch (_) {
      // fall through to JSON snapshot
    }
  }

  const fb = loadJsonFallback();
  if (!fb || !fb.tables) return { source: 'none', athlete: null, stats: {}, gear: [], best_efforts_pr: [], counts: { activities: 0, best_efforts: 0, gear: 0 } };
  const t = fb.tables;
  const a = (t.athlete || [])[0] || null;
  const s = (t.athlete_stats || [])[0] || null;
  const gear = (t.gear || []).map((g) => ({
    id: g.id,
    name: g.name,
    brand_name: g.brand_name,
    model_name: g.model_name,
    primary_gear: Boolean(g.primary_gear),
    distance: Number(g.distance || 0),
    activity_type: g.activity_type || 'Run',
  })).sort((x, y) => y.distance - x.distance);

  return {
    source: 'json-fallback',
    athlete: a ? {
      id: String(a.id),
      username: a.username,
      firstname: a.firstname,
      lastname: a.lastname,
      city: a.city,
      state: a.state,
      country: a.country,
      sex: a.sex,
      weight: a.weight,
      fetched_at: a.fetched_at,
    } : null,
    stats: s ? s.raw : {},
    fetched_at: s ? s.fetched_at : fb.exported_at,
    gear,
    best_efforts_pr: pickBestEffortsPr(t.best_efforts),
    counts: {
      activities: (t.activities || []).length,
      best_efforts: (t.best_efforts || []).length,
      gear: gear.length,
    },
  };
}

async function getActivities(searchParams) {
  const limit = Math.min(Math.max(Number(searchParams.get('limit') || 100), 1), 500);
  const offset = Math.max(Number(searchParams.get('offset') || 0), 0);
  const sport = (searchParams.get('sport') || '').trim();

  const pool = getPool();
  if (pool) {
    try {
      const where = sport ? 'WHERE LOWER(sport_type) = LOWER($1) OR LOWER(type) = LOWER($1)' : '';
      const args = sport ? [sport] : [];
      const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM activities ${where}`, args);
      const listArgs = sport ? [sport, limit, offset] : [limit, offset];
      const listSql = `
        SELECT id, name, sport_type, type, start_date, start_date_local, distance,
               moving_time, elapsed_time, total_elevation_gain, average_speed, max_speed,
               average_heartrate, max_heartrate, average_cadence, calories, device_name,
               gear_id, pr_count, achievement_count, has_gps_stream, has_hr_stream,
               has_heartrate, map_polyline, stream_hr_avg, stream_hr_max, stream_cadence_avg
        FROM activities ${where}
        ORDER BY start_date DESC
        LIMIT $${args.length + 1} OFFSET $${args.length + 2}`;
      const rows = await pool.query(listSql, listArgs);
      return {
        source: 'postgres',
        total: countRes.rows[0]?.total || 0,
        offset,
        limit,
        activities: rows.rows.map(summarizeActivity),
      };
    } catch (_) {
      // fall through to JSON
    }
  }

  const fb = loadJsonFallback();
  let list = (fb && fb.tables && fb.tables.activities) ? fb.tables.activities.slice() : [];
  if (sport) {
    const sl = sport.toLowerCase();
    list = list.filter((a) =>
      String(a.sport_type || '').toLowerCase() === sl ||
      String(a.type || '').toLowerCase() === sl
    );
  }
  list.sort((a, b) => String(b.start_date || '').localeCompare(String(a.start_date || '')));
  const total = list.length;
  return {
    source: fb ? 'json-fallback' : 'none',
    total,
    offset,
    limit,
    activities: list.slice(offset, offset + limit).map(summarizeActivity),
  };
}

function downsample(arr, maxPoints = 300) {
  if (!Array.isArray(arr) || arr.length <= maxPoints) return arr;
  const step = arr.length / maxPoints;
  const out = [];
  for (let i = 0; i < maxPoints; i++) {
    out.push(arr[Math.floor(i * step)]);
  }
  return out;
}

async function getActivityDetail(activityId) {
  const id = String(activityId || '').replace(/^strava:/, '').trim();
  if (!/^\d+$/.test(id)) return null;

  const pool = getPool();
  if (pool) {
    try {
      const act = await pool.query('SELECT * FROM activities WHERE id = $1 LIMIT 1', [id]);
      if (!act.rows.length) return null;
      const [laps, eff, seg, str] = await Promise.all([
        pool.query('SELECT lap_index, name, distance, moving_time, elapsed_time, total_elevation_gain, average_speed, average_heartrate, max_heartrate, average_cadence FROM activity_laps WHERE activity_id = $1 ORDER BY lap_index ASC', [id]),
        pool.query('SELECT name, distance_m, elapsed_time, moving_time, pr_rank FROM best_efforts WHERE activity_id = $1 ORDER BY distance_m ASC', [id]),
        pool.query('SELECT segment_name AS name, distance, elapsed_time, moving_time, pr_rank FROM segment_efforts WHERE activity_id = $1 ORDER BY start_date ASC LIMIT 50', [id]),
        pool.query('SELECT type, original_size, data FROM activity_streams WHERE activity_id = $1', [id]),
      ]);
      const streams = {};
      for (const s of str.rows) {
        streams[s.type] = downsample(s.data, 300);
      }
      return {
        source: 'postgres',
        activity: summarizeActivity(act.rows[0]),
        laps: laps.rows,
        best_efforts: eff.rows,
        segment_efforts: seg.rows,
        streams,
      };
    } catch (_) {
      // fall through
    }
  }

  const fb = loadJsonFallback();
  if (!fb || !fb.tables) return null;
  const t = fb.tables;
  const row = (t.activities || []).find((a) => String(a.id) === id);
  if (!row) return null;
  const laps = (t.activity_laps || [])
    .filter((l) => String(l.activity_id) === id)
    .sort((a, b) => Number(a.lap_index || 0) - Number(b.lap_index || 0))
    .map((l) => ({
      lap_index: l.lap_index,
      name: l.name,
      distance: l.distance,
      moving_time: l.moving_time,
      elapsed_time: l.elapsed_time,
      total_elevation_gain: l.total_elevation_gain,
      average_speed: l.average_speed,
      average_heartrate: l.average_heartrate,
      max_heartrate: l.max_heartrate,
      average_cadence: l.average_cadence,
    }));
  const best_efforts = (t.best_efforts || [])
    .filter((e) => String(e.activity_id) === id)
    .sort((a, b) => Number(a.distance_m || 0) - Number(b.distance_m || 0))
    .map((e) => ({
      name: e.name,
      distance_m: e.distance_m,
      elapsed_time: e.elapsed_time,
      moving_time: e.moving_time,
      pr_rank: e.pr_rank,
    }));
  const segment_efforts = (t.segment_efforts || [])
    .filter((e) => String(e.activity_id) === id)
    .slice(0, 50)
    .map((e) => ({
      name: e.name,
      distance: e.distance,
      elapsed_time: e.elapsed_time,
      moving_time: e.moving_time,
      pr_rank: e.pr_rank,
    }));
  const streams = {};
  for (const s of (t.activity_streams || []).filter((x) => String(x.activity_id) === id)) {
    streams[s.type] = downsample(s.data, 300);
  }
  return {
    source: 'json-fallback',
    activity: summarizeActivity(row),
    laps,
    best_efforts,
    segment_efforts,
    streams,
  };
}

function triggerSync() {
  return new Promise((resolve) => {
    if (process.env.STRAVA_INBOUND_ENABLED === 'false') {
      return getStats().then((st) =>
        resolve({
          ok: true,
          mode: 'inbound-frozen',
          message: 'Strava inbound is frozen (HuaBand is single source of truth)',
          counts: st.counts,
          source: st.source,
        })
      );
    }
    if (!SYNC_SCRIPT || !fs.existsSync(SYNC_SCRIPT)) {
      jsonCache = { mtimeMs: 0, data: null };
      return getStats().then((st) =>
        resolve({ ok: true, mode: 'reloaded-snapshot', counts: st.counts, source: st.source })
      );
    }
    execFile('node', [SYNC_SCRIPT], { timeout: 90000 }, async (err, stdout, stderr) => {
      const st = await getStats();
      if (err) {
        return resolve({
          ok: false,
          mode: 'strava-sync',
          error: (stderr || err.message || 'sync failed').trim().slice(0, 300),
          counts: st.counts,
          source: st.source,
        });
      }
      resolve({
        ok: true,
        mode: 'strava-sync',
        output: (stdout || '').trim().slice(0, 300),
        counts: st.counts,
        source: st.source,
      });
    });
  });
}

module.exports = {
  getStats,
  getActivities,
  getActivityDetail,
  triggerSync,
};
