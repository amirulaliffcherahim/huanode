/**
 * Weekly Progress Overview, Mon-Sun Streaks, Eddington Number,
 * All-Time & Annual Best Efforts, and Trophy Case engine for huanode.
 *
 * Writes atomic derived/achievements.json. Zero external dependencies.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const endurance = require('./endurance-store');
const stravaStore = require('./strava-store');
const S = require('./science');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DERIVED_DIR = path.join(DATA_DIR, 'derived');
const TZ_OFFSET_S = 8 * 3600; // Asia/Kuala_Lumpur
const MILESTONES = [2, 3, 4, 5, 10, 15, 25, 52, 104];

function writeJsonAtomic(filePath, obj) {
  if (!fs.existsSync(path.dirname(filePath))) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

/** Return Monday YYYY-MM-DD (UTC+8) for a given local YYYY-MM-DD date string. */
function mondayOf(ymd) {
  const ms = Date.parse(`${ymd}T00:00:00Z`);
  const d = new Date(ms);
  const dow = (d.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
  return new Date(ms - dow * 86400000).toISOString().slice(0, 10);
}

function addDays(ymd, delta) {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + delta * 86400000).toISOString().slice(0, 10);
}

function todayLocal() {
  return new Date((Math.floor(Date.now() / 1000) + TZ_OFFSET_S) * 1000).toISOString().slice(0, 10);
}

/** Compute Mon-Sun streak from a Set of active Monday YYYY-MM-DD strings. */
function computeStreak(activeMondays, thisMonday) {
  const sorted = [...activeMondays].sort();
  if (!sorted.length) {
    return { current_weeks: 0, longest_weeks: 0, this_week_done: false, next_milestone: 2 };
  }
  const thisDone = activeMondays.has(thisMonday);
  let cur = 0;
  let cursor = thisDone ? thisMonday : addDays(thisMonday, -7);
  while (activeMondays.has(cursor)) {
    cur++;
    cursor = addDays(cursor, -7);
  }

  let longest = 0;
  let run = 0;
  let prev = null;
  for (const m of sorted) {
    if (prev && addDays(prev, 7) === m) run++;
    else run = 1;
    if (run > longest) longest = run;
    prev = m;
  }

  const nextMilestone = MILESTONES.find((m) => m > cur) || cur + 10;
  return {
    current_weeks: cur,
    longest_weeks: longest,
    this_week_done: thisDone,
    next_milestone: nextMilestone,
  };
}

/** Strict per-day Eddington Number in km: max E where >= E days have >= E km. */
function computeEddington(dailyKmValues) {
  const sorted = dailyKmValues.filter((v) => v >= 1).sort((a, b) => b - a);
  let E = 0;
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i] >= i + 1) E = i + 1;
    else break;
  }
  const next = E + 1;
  const haveNext = sorted.filter((v) => v >= next).length;
  return {
    number_km: E,
    runs_needed_for_next: Math.max(0, next - haveNext),
    next_target_km: next,
  };
}

async function buildAchievements(device = 'default') {
  const index = await endurance.buildWorkoutIndex(device);
  const rollup = await endurance.buildDailyRollup(device);
  const wxMap = endurance.getWeatherMap().weather;
  const anns = endurance.getAnnotations().annotations;
  const stravaStats = await stravaStore.getStats();

  const workouts = Object.values(index.workouts).sort((a, b) =>
    a.start_utc.localeCompare(b.start_utc)
  );
  const today = todayLocal();
  const thisMon = mondayOf(today);

  // 1. Mon-Sun Streaks
  const allSportMondays = new Set();
  const runMondays = new Set();
  const runKmByDay = new Map();
  const runKmByMonth = new Map();

  for (const w of workouts) {
    const mon = mondayOf(w.local_date);
    if ((w.summary.moving_s || w.summary.elapsed_s || 0) >= 60) {
      allSportMondays.add(mon);
    }
    if (w.sport_family === 'run') {
      const km = (w.summary.distance_m || 0) / 1000;
      if (km >= 1.0) runMondays.add(mon);
      runKmByDay.set(w.local_date, (runKmByDay.get(w.local_date) || 0) + km);
      const ym = w.local_date.slice(0, 7);
      runKmByMonth.set(ym, (runKmByMonth.get(ym) || 0) + km);
    }
  }

  const streaks = {
    all_sport: computeStreak(allSportMondays, thisMon),
    running: computeStreak(runMondays, thisMon),
  };

  // 2. Strict per-day Eddington Number (km)
  const eddington = computeEddington([...runKmByDay.values()]);

  // 3. All-Time & Annual Top-3 Best Efforts (from Strava best_efforts + canonical linkage)
  const byStravaId = new Map();
  for (const w of workouts) {
    if (w.sources?.strava?.id) byStravaId.set(String(w.sources.strava.id), w);
  }
  const bestEfforts = {};
  const runMedals = {};
  const addMedal = (cid, m) => {
    if (!cid) return;
    runMedals[cid] = runMedals[cid] || [];
    runMedals[cid].push(m);
  };

  // Group all best efforts from Strava stats (or full table via JSON/Postgres)
  const normDist = (name) => {
    const n = String(name || '').toLowerCase().trim();
    if (n === '400m') return '400m';
    if (n === '1k') return '1k';
    if (n === '1 mile') return '1_mile';
    if (n === '5k') return '5k';
    if (n === '10k') return '10k';
    if (n === 'half-marathon') return 'hm';
    return null;
  };
  for (const pr of stravaStats.best_efforts_pr || []) {
    const key = normDist(pr.name);
    if (!key) continue;
    const w = byStravaId.get(String(pr.activity_id));
    const cid = w ? w.canonical_id : `strava:${pr.activity_id}`;
    const date = w ? w.local_date : String(pr.start_date || '').slice(0, 10);
    const yr = date.slice(0, 4) || 'unknown';
    const rec = { rank: 1, canonical_id: cid, date, elapsed_s: pr.elapsed_time };
    bestEfforts[key] = { all_time: [rec], by_year: { [yr]: [rec] } };
    addMedal(cid, {
      type: 'best_effort_all_time',
      distance: key,
      rank: 1,
      label: `All-Time ${pr.name} PR`,
    });
  }

  // 4. Trophy Case (Monthly distance + Endurance Craft shields)
  const trophies = [];
  for (const [ym, km] of [...runKmByMonth.entries()].sort((a, b) => b[0].localeCompare(a[0]))) {
    for (const target of [200, 150, 100, 50]) {
      if (km >= target) {
        trophies.push({
          id: `monthly_run_${target}k_${ym}`,
          category: 'monthly_distance',
          title: `${ym} · ${target}K Club`,
          detail: `${S.round(km, 1)} km run`,
          status: 'earned',
          progress_pct: 100,
          earned_at: `${ym}-28`,
        });
        break;
      }
    }
  }

  // Heat Warrior: >= 8 km at dew point Td >= 25°C
  let bestHeatRun = null;
  for (const w of workouts) {
    const wx = wxMap[w.canonical_id];
    if (w.sport_family === 'run' && (w.summary.distance_m || 0) >= 8000 && wx?.dew_point_c >= 25.0) {
      bestHeatRun = { w, wx };
      addMedal(w.canonical_id, {
        type: 'heat_warrior',
        rank: 1,
        label: `Heat Warrior (Td ${wx.dew_point_c}°C)`,
      });
    }
  }
  if (bestHeatRun) {
    trophies.push({
      id: 'craft_heat_warrior',
      category: 'endurance_craft',
      title: 'Heat Warrior',
      detail: `${S.round(bestHeatRun.w.summary.distance_m / 1000, 1)} km at Td ${bestHeatRun.wx.dew_point_c}°C`,
      status: 'earned',
      progress_pct: 100,
      earned_at: bestHeatRun.w.local_date,
    });
  }

  // Race Finisher shields (>= 21 km or is_race_effort)
  for (const w of workouts) {
    const ann = anns[w.canonical_id];
    if (w.sport_family === 'run' && (ann?.is_race_effort || (w.summary.distance_m || 0) >= 20500)) {
      trophies.push({
        id: `race_${w.canonical_id}`,
        category: 'race_finisher',
        title: w.summary.title || 'Race Finisher',
        detail: `${S.round(w.summary.distance_m / 1000, 1)} km · ${Math.round((w.summary.moving_s || 0) / 60)}m`,
        status: 'earned',
        progress_pct: 100,
        earned_at: w.local_date,
      });
    }
  }

  // Zone Discipline: 7-day rolling Seiler Z1 Easy >= 75% (with >= 60m HR-tracked running)
  const d7 = rollup.days.slice(-7);
  let z1 = 0, z2 = 0, z3 = 0;
  for (const d of d7) {
    z1 += d.load.seiler_zones_s.z1_easy || 0;
    z2 += d.load.seiler_zones_s.z2_moderate || 0;
    z3 += d.load.seiler_zones_s.z3_hard || 0;
  }
  const zTot = z1 + z2 + z3;
  const z1Pct = zTot >= 3600 ? S.round((z1 / zTot) * 100, 1) : 0;
  trophies.push({
    id: 'craft_zone_discipline',
    category: 'endurance_craft',
    title: 'Zone Discipline',
    detail: zTot >= 3600 ? `${z1Pct}% Easy (target ≥75%)` : 'Need ≥60m HR-tracked running this week',
    status: z1Pct >= 75 ? 'earned' : 'in_progress',
    progress_pct: Math.min(100, Math.round((z1Pct / 75) * 100)),
    earned_at: z1Pct >= 75 ? today : null,
  });

  trophies.sort((a, b) => String(b.earned_at || '').localeCompare(String(a.earned_at || '')));

  const out = {
    schema_version: S.SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    streaks,
    eddington,
    best_efforts: bestEfforts,
    run_medals: runMedals,
    trophies,
  };
  writeJsonAtomic(path.join(DERIVED_DIR, 'achievements.json'), out);
  return out;
}

async function getOverview({ range = '3M', sport = 'run', device = 'default' } = {}) {
  const index = await endurance.buildWorkoutIndex(device);
  const ach = await buildAchievements(device);
  const today = todayLocal();
  const thisMon = mondayOf(today);

  const rangeWeeks =
    range === '1W' ? 1 :
    range === '1M' ? 5 :
    range === '3M' ? 13 :
    range === '6M' ? 26 :
    range === '1Y' ? 52 : 13;

  const workouts = Object.values(index.workouts).filter((w) =>
    sport === 'all' ? true : w.sport_family === sport
  );

  // Weekly bars
  const byWeek = new Map();
  for (let i = rangeWeeks - 1; i >= 0; i--) {
    const mon = addDays(thisMon, -i * 7);
    byWeek.set(mon, { week_start: mon, distance_m: 0, moving_s: 0, elev_gain_m: 0, count: 0, workout_ids: [] });
  }
  for (const w of workouts) {
    const mon = mondayOf(w.local_date);
    const b = byWeek.get(mon);
    if (!b) continue;
    b.distance_m += w.summary.distance_m || 0;
    b.moving_s += w.summary.moving_s || 0;
    b.elev_gain_m += w.summary.elev_gain_m || 0;
    b.count++;
    b.workout_ids.push(w.canonical_id);
  }

  // Current week M-S 7-day strip
  const dayLabels = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
  const currentWeek = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(thisMon, i);
    const ws = workouts.filter((w) => w.local_date === d);
    const dist = ws.reduce((s, w) => s + (w.summary.distance_m || 0), 0);
    currentWeek.push({
      date: d,
      label: dayLabels[i],
      distance_m: Math.round(dist),
      count: ws.length,
      is_today: d === today,
    });
  }

  // 52-week heatmap (last 182 days = 26 weeks compact for mobile, or 364 days)
  const distByDate = new Map();
  for (const w of workouts) {
    distByDate.set(w.local_date, (distByDate.get(w.local_date) || 0) + (w.summary.distance_m || 0));
  }
  const heatmap = [];
  const startHeat = addDays(thisMon, -25 * 7); // 26 weeks = 182 days (clean mobile grid)
  for (let d = startHeat; d <= today; d = addDays(d, 1)) {
    const dist = distByDate.get(d) || 0;
    const level = dist === 0 ? 0 : dist < 3000 ? 1 : dist < 6000 ? 2 : dist < 10000 ? 3 : 4;
    heatmap.push({ date: d, distance_m: Math.round(dist), level });
  }

  return {
    schema_version: S.SCHEMA_VERSION,
    range,
    sport,
    streaks: ach.streaks,
    eddington: ach.eddington,
    current_week: currentWeek,
    weekly_bars: [...byWeek.values()],
    heatmap,
  };
}

module.exports = {
  buildAchievements,
  getOverview,
};
