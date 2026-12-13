/**
 * Deterministic training guardrails. The LLM only arranges sessions inside
 * these limits; it never invents load, pace or medical rules.
 *
 * Inputs come from stores hua-node already computes:
 *   PMC (CTL/ATL/TSB), VDOT + pace bands, 14d running volume, sleep average,
 *   pain/soreness annotations, next race event, risk safe-max.
 */
const science = require('./science');

const risk = require('./risk');

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function isoDate(d) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
    d.getUTCDate(),
  ).padStart(2, '0')}`;
}

function nextMonday(from = new Date()) {
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const dow = d.getUTCDay(); // 0 Sun
  const add = dow === 1 ? 0 : (8 - dow) % 7;
  d.setUTCDate(d.getUTCDate() + add);
  return isoDate(d);
}

function sum(arr) {
  return arr.reduce((a, b) => a + (Number(b) || 0), 0);
}

async function buildContext(device, opts = {}) {
  // Lazy requires keep module load order simple for tests.
  const endurance = require('./endurance-store');
  const store = require('./health-store');
  const analytics = require('./analytics');
  const queue = require('./sync-queue');

  // One rollup shared by PMC and risk: two full archive reads used to push
  // the worker past pm2's memory cap mid-generation.
  const rollup = await endurance.buildDailyRollup(device);
  const pmc = await endurance.getPmcResponse(30, device, rollup);
  const latest = pmc.latest_day || {};
  const days = pmc.series || [];
  const today = new Date();

  // Last-14-day running volume, in Monday-aligned weekly buckets.
  const runs14 = days
    .slice(-14)
    .flatMap((d) =>
      (d.workout_ids || []).length || d.activity?.run_distance_m
        ? [{ date: d.date, distanceKm: (d.activity?.run_distance_m || 0) / 1000 }]
        : [],
    );
  const km14 = sum(runs14.map((r) => r.distanceKm));
  const weekStartOf = (dateStr) => {
    const d = new Date(dateStr + 'T00:00:00Z');
    const dow = (d.getUTCDay() + 6) % 7;
    d.setUTCDate(d.getUTCDate() - dow);
    return d.toISOString().slice(0, 10);
  };
  const weeklyKm = {};
  for (const d of days) {
    const wk = weekStartOf(d.date);
    weeklyKm[wk] = (weeklyKm[wk] || 0) + (d.activity?.run_distance_m || 0) / 1000;
  }
  const currWeekStart = weekStartOf(isoDate(today));
  const prevWeekStart = isoDate(
    new Date(Date.parse(currWeekStart + 'T00:00:00Z') - 7 * 86400000),
  );
  const lastWeekKm = Math.round((weeklyKm[prevWeekStart] || 0) * 10) / 10;
  const twoWeekAvgKm =
    Math.round((((weeklyKm[prevWeekStart] || 0) + (weeklyKm[currWeekStart] || 0)) / 2) * 10) / 10;

  // Sleep + pain from existing stores.
  const a = analytics.handleAnalytics(new URLSearchParams({ device, days: '14' }));
  const sleep14 = Number(a?.baselines?.sleepMinutes7d) || null;

  const anns = endurance.getAnnotations().annotations || {};
  const painEntries = Object.entries(anns)
    .map(([id, v]) => ({
      id,
      soreness: v?.soreness ?? null,
      site: v?.pain_site || null,
      // Annotations store ISO strings; Number() on those is NaN.
      updatedAt: Math.floor(Date.parse(v?.updated_at || '') / 1000) || 0,
    }))
    .filter((p) => p.site || p.soreness != null)
    .sort((x, y) => y.updatedAt - x.updatedAt);
  const recentPain = painEntries.find(
    // Tendon pain lingers: a 14-day window keeps speedwork off a sore Achilles.
    (p) => Date.now() / 1000 - p.updatedAt <= 14 * 86400,
  ) || null;

  const events = (queue.handleEventsGet(new URLSearchParams({ device })).events || [])
    .filter((e) => e.date && e.date >= isoDate(today) && !e.deleted)
    .sort((x, y) => (x.date < y.date ? -1 : 1));
  // Every race on the calendar, not just the next one: a season is planned as
  // a sequence, and each goal carries the pace it demands.
  const upcomingEvents = events.slice(0, 12).map((e) => {
    const km = Number(e.distanceKm) || null;
    const targetMin = e.targetMin != null ? Number(e.targetMin) : null;
    return {
      name: e.name || 'Race',
      date: e.date,
      distance_km: km,
      target_min: targetMin,
      goal_pace_sec_per_km:
        targetMin && km ? Math.round((targetMin * 60) / km) : null,
      days_to: Math.ceil((Date.parse(e.date + 'T00:00:00Z') - Date.now()) / 86400000),
    };
  });
  const nextEvent = upcomingEvents[0] || null;
  const daysToRace = nextEvent ? nextEvent.days_to : null;

  // Last week, as it actually happened: the model plans forward from this, not
  // from a fantasy starting point.
  const weekStartMs = Date.parse((opts.weekStart || nextMonday()) + 'T00:00:00Z');
  const lastStart = isoDate(new Date(weekStartMs - 7 * 86400000));
  const lastEnd = isoDate(new Date(weekStartMs - 86400000));
  const lastDays = days.filter((d) => d.date >= lastStart && d.date <= lastEnd);
  const lastKm = Math.round(
    lastDays.reduce((n, d) => n + (d.activity?.run_distance_m || 0) / 1000, 0) * 10,
  ) / 10;
  const lastLongKm = Math.round(
    lastDays.reduce(
      (m, d) => Math.max(m, (d.activity?.run_distance_m || 0) / 1000),
      0,
    ) * 10,
  ) / 10;
  const lastRunDays = lastDays.filter((d) => (d.activity?.run_distance_m || 0) > 0).length;
  const lastPlanned = store
    .readAll('planner_sessions', device)
    .filter((s) => s.date >= lastStart && s.date <= lastEnd).length;
  const lastDone = store
    .dedupeBy(
      store.readAll('planner_session_done', device),
      (r) => r.session_id || r.date + '|' + r.title,
    )
    .filter((r) => r.done && r.date >= lastStart && r.date <= lastEnd).length;
  const lastWeek = {
    start: lastStart,
    end: lastEnd,
    km: lastKm,
    long_run_km: lastLongKm,
    run_days: lastRunDays,
    rest_days: Math.max(0, 7 - lastRunDays),
    planned_sessions: lastPlanned,
    done_sessions: lastDone,
    adherence_pct: lastPlanned
      ? Math.round((Math.min(lastDone, lastPlanned) / lastPlanned) * 100)
      : null,
  };

  const vdot = latest.fitness?.vdot_current || endurance.getProfile().vdot?.current_vdot || 30.8;
  const paces = science.vdotTrainingPaces(vdot).zones;
  const tsb = latest.pmc?.run_tsb ?? 0;

  let safeMaxKm = null;
  try {
    const r = risk.computeRisk(rollup.days || [], {});
    safeMaxKm = r.safe_max_km_today ?? null;
  } catch (_) {
    safeMaxKm = null;
  }

  return {
    device,
    weekStart: opts.weekStart || nextMonday(),
    vdot,
    paces,
    ctl: latest.pmc?.run_ctl ?? null,
    atl: latest.pmc?.run_atl ?? null,
    tsb,
    rhr: latest.recovery?.nocturnal_rhr_bpm ?? null,
    sleep14_min: sleep14,
    lastWeekKm,
    twoWeekAvgKm,
    km14: Math.round(km14 * 10) / 10,
    recentPain,
    nextEvent,
    daysToRace,
    events: upcomingEvents,
    lastWeek,
    safeMaxKm,
    projection: latest.fitness?.predictions_s || null,
  };
}

function racePhase(daysToRace) {
  if (daysToRace == null) return 'base';
  if (daysToRace <= 14) return 'taper';
  if (daysToRace <= 42) return 'peak';
  if (daysToRace <= 84) return 'build';
  return 'base';
}

/**
 * Hard envelope. Every rule here is deterministic and testable.
 */
function computeEnvelope(ctx, prefs = {}) {
  const avg = ctx.twoWeekAvgKm || 0;
  const tsb = Number(ctx.tsb) || 0;
  const sleepDebt = ctx.sleep14_min != null && ctx.sleep14_min < 360;
  const painGate =
    ctx.recentPain &&
    (Number(ctx.recentPain.soreness) >= 3 || ctx.recentPain.site);
  const deload = tsb < -15 || sleepDebt;

  let cap = avg > 0 ? avg * 1.1 : 15;
  if (deload) cap = Math.max(6, cap * 0.75);
  if (ctx.safeMaxKm != null) cap = Math.min(cap, ctx.safeMaxKm * 3);
  cap = Math.round(cap * 10) / 10;

  const maxSingle = Math.round(
    Math.min(
      ctx.safeMaxKm != null ? ctx.safeMaxKm : cap * 0.5,
      Math.max(4, cap * 0.45),
      painGate ? 5 : 999,
    ) * 10,
  ) / 10;

  const intensityGate = painGate ? 'easy_only' : 'normal';
  const phase = racePhase(ctx.daysToRace);
  const lockedRestDays = (prefs.rest_days || []).filter((d) => DAYS.includes(d));
  // Rest is a contract, not a suggestion: at least min_rest_days full rest
  // days, and locked rest days can only raise that floor.
  const minRestDays = Math.max(
    1,
    Math.min(3, Math.round(Number(prefs.min_rest_days) || 1)),
  );
  const restTarget = Math.max(lockedRestDays.length, minRestDays);
  const activeDays = Math.max(1, 7 - restTarget);
  const qualityDays = (prefs.quality_days || [])
    .filter((d) => DAYS.includes(d))
    .filter((d) => !lockedRestDays.includes(d));
  // Same rest layout the deterministic fallback builds: extra rest days sit at
  // the end of the unlocked week, so the long run closes the active block.
  const unlockedDays = DAYS.filter((d) => !lockedRestDays.includes(d));
  const extraRestDays = Math.max(
    0,
    Math.min(restTarget - lockedRestDays.length, unlockedDays.length - 3),
  );
  const extraRestSet = new Set(
    unlockedDays.slice(unlockedDays.length - extraRestDays),
  );
  const longRunDay = [...unlockedDays]
    .filter((d) => !extraRestSet.has(d))
    .pop();
  const runsCap = Math.min(
    Math.max(Number(prefs.runs_per_week) || 4, 2),
    6,
    activeDays,
  );
  // A race inside the week owns its day and the day before: no strength block
  // there, and race day itself is the hard run.
  const weekStartIso = ctx.weekStart || nextMonday();
  const isoAt = (i) =>
    isoDate(new Date(Date.parse(weekStartIso + 'T00:00:00Z') + i * 86400000));
  const raceIndex = (ctx.events || []).findIndex((e) =>
    DAYS.some((_, i) => isoAt(i) === e.date),
  );
  const raceDayIdx =
    raceIndex >= 0
      ? DAYS.findIndex((_, i) => isoAt(i) === (ctx.events || [])[raceIndex].date)
      : -1;
  const race =
    raceIndex >= 0 ? { index: raceDayIdx, ...(ctx.events || [])[raceIndex] } : null;
  const raceBlocked = new Set(
    raceDayIdx >= 0 ? [DAYS[raceDayIdx], DAYS[raceDayIdx - 1]].filter(Boolean) : [],
  );
  // Heavy strength rides a standalone day or a hard run day. The long run is
  // easy, so it can never host it.
  const calHostDays = (intensityGate === 'easy_only' ? [] : qualityDays).filter(
    (d) => !extraRestSet.has(d) && d !== longRunDay && !raceBlocked.has(d),
  );

  return {
    max_weekly_km: cap,
    max_single_run_km: maxSingle,
    intensity_gate: intensityGate,
    race_phase: phase,
    deload_reason: tsb < -15 ? 'tsb_below_-15' : sleepDebt ? 'sleep_debt' : null,
    pain_guard: painGate
      ? {
          site: ctx.recentPain.site || 'focal pain',
          soreness: ctx.recentPain.soreness,
          rule: 'easy_only + no speedwork; tendon loading only',
        }
      : null,
    paces_sec_per_km: {
      easy: ctx.paces.E.adjusted_sec_per_km,
      long: ctx.paces.E.adjusted_sec_per_km,
      threshold: ctx.paces.T.adjusted_sec_per_km,
      interval: ctx.paces.I.adjusted_sec_per_km,
    },
    quality_days: intensityGate === 'easy_only' ? [] : qualityDays,
    min_rest_days: minRestDays,
    rest_target: restTarget,
    active_days: activeDays,
    am_pm_split: prefs.am_pm_split !== false,
    am_pm_order: ['auto', 'run_am_strength_pm', 'strength_am_run_pm'].includes(prefs.am_pm_order)
      ? prefs.am_pm_order
      : 'auto',
    hard_days_hard: prefs.hard_days_hard !== false,
    race,
    // Rest days remove slots, so the achievable counts shrink with them. Heavy
    // strength needs its own day or a hard run day (hard days hard).
    runs_per_week: runsCap,
    calisthenics_per_week: Math.min(
      Math.max(Number(prefs.calisthenics_per_week) || 3, 0),
      5,
      Math.max(0, activeDays - runsCap + calHostDays.length),
    ),
  };
}

module.exports = {
  DAYS,
  buildContext,
  computeEnvelope,
  nextMonday,
  racePhase,
  isoDate,
};
