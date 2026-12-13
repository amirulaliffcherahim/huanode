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
      id: e.id,
      name: e.name || 'Race',
      date: e.date,
      distance_km: km,
      priority: e.priority === 'B' || e.priority === 'C' ? e.priority : 'A',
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

  const weekStartIso = opts.weekStart || nextMonday();
  const todayIso = isoDate(today);
  const futureEvents = events
    .filter((e) => e.date >= todayIso)
    .slice(0, 12)
    .map((e) => {
      const en = science.enrichEvent(e, vdot);
      const daysOut = daysBetween(weekStartIso, en.date);
      return { ...en, days_out: daysOut, weeks_out: Math.ceil(daysOut / 7) };
    })
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  const periodization = blockPhase(weekStartIso, futureEvents);

  // --- Horizon 1: previous month (macro durability) -------------------------
  const weekKm = (startIso) => {
    const endIso = isoDate(new Date(Date.parse(startIso + 'T00:00:00Z') + 6 * 86400000));
    const rows = days.filter((d) => d.date >= startIso && d.date <= endIso);
    return {
      km: Math.round(rows.reduce((n, d) => n + (d.activity?.run_distance_m || 0) / 1000, 0) * 10) / 10,
      longest: Math.round(
        rows.reduce((m, d) => Math.max(m, (d.activity?.run_distance_m || 0) / 1000), 0) * 10,
      ) / 10,
    };
  };
  const completedWeeks = [];
  for (let k = 4; k >= 1; k--) {
    const start = isoDate(new Date(Date.parse(weekStartIso + 'T00:00:00Z') - k * 7 * 86400000));
    completedWeeks.push(weekKm(start));
  }
  const weeklyKms = completedWeeks.map((w) => w.km);
  const fourWeekAvgKm =
    Math.round((weeklyKms.reduce((a, b) => a + b, 0) / 4) * 10) / 10;
  const fourWeekLongestKm = Math.max(0, ...completedWeeks.map((w) => w.longest));
  const ctlNow = latest.pmc?.run_ctl ?? null;
  const ctl28Ago =
    days.length >= 29 ? days[days.length - 29]?.pmc?.run_ctl ?? null : null;
  const ctlDelta28 =
    ctlNow != null && ctl28Ago != null
      ? Math.round((ctlNow - ctl28Ago) * 10) / 10
      : null;
  const ctlTrend =
    ctlDelta28 == null ? 'unknown' : ctlDelta28 > 1 ? 'building' : ctlDelta28 < -1 ? 'dropping' : 'flat';
  const a30 = analytics.handleAnalytics(new URLSearchParams({ device, days: '30' }));
  const zone30 = a30.physiology?.zoneMinutes || {};
  const zoneTotal =
    (zone30.z1 || 0) + (zone30.z2 || 0) + (zone30.z3 || 0) + (zone30.z4 || 0) + (zone30.z5 || 0);
  const pct = (n) => (zoneTotal ? Math.round((n / zoneTotal) * 100) : null);
  const seiler30 = {
    easy_pct: zoneTotal ? pct((zone30.z1 || 0) + (zone30.z2 || 0)) : null,
    mod_pct: zoneTotal ? pct(zone30.z3 || 0) : null,
    hard_pct: zoneTotal ? pct((zone30.z4 || 0) + (zone30.z5 || 0)) : null,
  };
  const fourWeekStart = isoDate(
    new Date(Date.parse(weekStartIso + 'T00:00:00Z') - 28 * 86400000),
  );
  const fourWeekPlanned = store
    .readAll('planner_sessions', device)
    .filter((r) => r.date >= fourWeekStart && r.date < weekStartIso).length;
  const fourWeekDone = store
    .dedupeBy(
      store.readAll('planner_session_done', device),
      (r) => r.session_id || r.date + '|' + r.title,
    )
    .filter((r) => r.done && r.date >= fourWeekStart && r.date < weekStartIso).length;
  const painFlareDays = new Set(
    Object.values(anns)
      .map((a) => String(a?.updated_at || '').slice(0, 10))
      .filter((d) => d && d >= fourWeekStart && d < weekStartIso),
  ).size;
  const lastThree = weeklyKms.slice(-3);
  const risingThree =
    lastThree.length === 3 && lastThree[0] < lastThree[1] && lastThree[1] < lastThree[2];
  const previousMonth = {
    weekly_km: weeklyKms,
    avg_km_4w: fourWeekAvgKm,
    longest_run_km_4w: fourWeekLongestKm,
    ctl_delta_28d: ctlDelta28,
    ctl_trend: ctlTrend,
    seiler_30d: seiler30,
    adherence_pct_4w: fourWeekPlanned
      ? Math.round((Math.min(fourWeekDone, fourWeekPlanned) / fourWeekPlanned) * 100)
      : null,
    pain_flare_days_28d: painFlareDays,
    needs_absorption_week:
      risingThree || (seiler30.easy_pct != null && seiler30.easy_pct < 70),
  };

  // --- Horizon 2: current week (live readiness) -----------------------------
  const weekEnd = isoDate(new Date(Date.parse(weekStartIso + 'T00:00:00Z') + 6 * 86400000));
  const curRows = days.filter((d) => d.date >= weekStartIso && d.date <= weekEnd);
  const curKm =
    Math.round(curRows.reduce((n, d) => n + (d.activity?.run_distance_m || 0) / 1000, 0) * 10) / 10;
  const curLongest =
    Math.round(curRows.reduce((m, d) => Math.max(m, (d.activity?.run_distance_m || 0) / 1000), 0) * 10) / 10;
  const curRunDays = curRows.filter((d) => (d.activity?.run_distance_m || 0) > 0).length;
  const planRowsWk = store
    .readAll('planner_sessions', device)
    .filter((r) => r.date >= weekStartIso && r.date <= weekEnd).length;
  const doneRowsWk = store
    .dedupeBy(
      store.readAll('planner_session_done', device),
      (r) => r.session_id || r.date + '|' + r.title,
    )
    .filter((r) => r.done && r.date >= weekStartIso && r.date <= weekEnd).length;
  const currentWeek = {
    week_start: weekStartIso,
    km: curKm,
    longest_run_km: curLongest,
    run_days: curRunDays,
    rest_days: Math.max(0, 7 - curRunDays),
    planned_sessions: planRowsWk,
    done_sessions: doneRowsWk,
    adherence_pct: planRowsWk
      ? Math.round((Math.min(doneRowsWk, planRowsWk) / planRowsWk) * 100)
      : null,
    atl: latest.pmc?.run_atl ?? null,
    tsb,
    sleep_7d_min: a30.baselines?.sleepMinutes7d ?? null,
    sleep_baseline_14d_min: sleep14,
    rhr_7d: a30.baselines?.rhr7d ?? null,
    rhr_28d: a30.baselines?.rhr28d ?? null,
    recent_pain: recentPain,
  };

  // Aimed pace never replaces physiology paces; it is carried alongside them.
  currentWeek.sleep_quality = sleepQualityStats(a30.sleepNights, 7, todayIso);
  previousMonth.sleep_quality_28d = sleepQualityStats(a30.sleepNights, 28, todayIso);
  const weightKg = Number(endurance.getProfile().weight_kg) || null;
  const wave = waveState(store, device, weekStartIso, {
    sleep14Min: sleep14,
    soreness: recentPain?.soreness ?? null,
  });
  const runningIq = require('./running-iq').coachingContext(device);

  const aimedRacePace =
    periodization.target_event?.aimed_pace_s_km ??
    periodization.target_event?.predicted_pace_s_km ??
    null;
  const aimedSource = periodization.target_event?.aimed_pace_s_km
    ? 'aimed'
    : aimedRacePace
      ? 'predicted'
      : null;

  return {
    device,
    weekStart: weekStartIso,
    future_events: futureEvents,
    previous_month: previousMonth,
    current_week: currentWeek,
    block_phase: periodization.phase,
    target_event: periodization.target_event,
    days_out_target: periodization.days_out,
    weeks_out_target: periodization.weeks_out,
    aimed_race_pace: aimedRacePace
      ? { s_per_km: aimedRacePace, source: aimedSource }
      : null,
    weight_kg: weightKg,
    wave,
    running_iq: runningIq,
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
    events: futureEvents,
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

/** True only for a real calendar date in YYYY-MM-DD form. */
/** Pull the requested long-run / quality day out of the free-text rule. */
function parseCustomRule(rule) {
  const text = String(rule || '').toLowerCase();
  const days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const findDay = (re) => {
    const m = text.match(re);
    if (!m) return null;
    const idx = days.indexOf(m[1]);
    return idx >= 0 ? labels[idx] : null;
  };
  const longRunDay = findDay(
    /(mon|tue|wed|thu|fri|sat|sun)[a-z]*\s+(?:is\s+)?(?:my\s+)?long\s+run/,
  );
  const qualityDay = findDay(
    /(mon|tue|wed|thu|fri|sat|sun)[a-z]*[^.]*?(?:threshold|vo2|tempo|interval|quality)/,
  );
  return { longRunDay, qualityDay };
}

function isValidIsoDate(value) {
  const v = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(v + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
}

function daysBetween(fromIso, toIso) {
  return Math.round(
    (Date.parse(toIso + 'T00:00:00Z') - Date.parse(fromIso + 'T00:00:00Z')) /
      86400000,
  );
}

/**
 * Deterministic periodisation for one training week.
 *   recovery   : a >=10 km race finished 1-7 days before the week starts
 *   race_week  : race date inside [weekStart, weekStart + 6]
 *   prep_taper : 8-14 days out
 *   peak       : 15-35 days out
 *   build      : 36-70 days out
 *   base       : >70 days out, or no registered race
 */
function blockPhase(weekStart, events = []) {
  const races = (events || [])
    .filter((e) => e && e.date)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  const kmOf = (e) => Number(e.distance_km ?? e.distanceKm) || 0;
  const finishedRecently = races.find((e) => {
    const after = daysBetween(e.date, weekStart); // positive when race is past
    return kmOf(e) >= 10 && after >= 1 && after <= 7;
  });
  const inWeek = races.find((e) => {
    const d = daysBetween(weekStart, e.date);
    return d >= 0 && d <= 6;
  });
  const upcoming = races.filter((e) => daysBetween(weekStart, e.date) > 6);
  const primary =
    upcoming.find((e) => (e.priority || 'A') === 'A') || upcoming[0] || null;
  const target = finishedRecently || inWeek || primary || null;
  const rawDaysOut = target ? daysBetween(weekStart, target.date) : null;
  // Recovery reports how many days have passed since the race.
  const daysOut = finishedRecently ? Math.abs(rawDaysOut) : rawDaysOut;
  let phase = 'base';
  if (finishedRecently) phase = 'recovery';
  else if (inWeek) phase = 'race_week';
  else if (daysOut != null && daysOut >= 8 && daysOut <= 14) phase = 'prep_taper';
  else if (daysOut != null && daysOut >= 15 && daysOut <= 35) phase = 'peak';
  else if (daysOut != null && daysOut >= 36 && daysOut <= 70) phase = 'build';
  return {
    phase,
    target_event: target,
    days_out: daysOut,
    weeks_out: daysOut == null ? null : Math.ceil(daysOut / 7),
    recovery_from: finishedRecently || null,
  };
}

function minutesOfDay(tsSec, tzOffsetS = 8 * 3600) {
  const d = new Date((Number(tsSec) + tzOffsetS) * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

function hhmmToMinutes(v) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || '').trim());
  return m ? (Number(m[1]) % 24) * 60 + Math.min(59, Number(m[2])) : null;
}

function minutesToHHMM(mins) {
  const v = ((Math.round(mins) % 1440) + 1440) % 1440;
  return String(Math.floor(v / 60)).padStart(2, '0') + ':' + String(v % 60).padStart(2, '0');
}

function stddev(values) {
  if (!values.length) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const varsum = values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / values.length;
  return Math.round(Math.sqrt(varsum) * 10) / 10;
}

/** Sleep architecture for the last N nights, from the band's stage logs. */
function sleepQualityStats(nights, days, todayIso) {
  const cutoff = new Date(Date.parse(todayIso + 'T00:00:00Z') - days * 86400000)
    .toISOString()
    .slice(0, 10);
  const rows = (nights || []).filter((n) => n.date >= cutoff && n.endTs);
  if (!rows.length) {
    return {
      nights: 0,
      avg_sleep_min: null,
      deep_pct: null,
      rem_pct: null,
      avg_awake_min: null,
      bedtime_consistency_sd_min: null,
      sleep_quality_flag: 'watch',
    };
  }
  const asleep = rows.map((n) => Number(n.asleep) || 0);
  const total = asleep.reduce((a, b) => a + b, 0);
  const sum = (k) => rows.reduce((a, n) => a + (Number(n[k]) || 0), 0);
  // Bedtime consistency only makes sense for real nights: a 20-minute nap at
  // 13:44 is not a bedtime. Shift the clock at 18:00 so 23:30 and 00:30 are
  // 60 minutes apart, never 1,380.
  const onsets = rows
    .filter((n) => (Number(n.asleep) || 0) >= 180)
    .map((n) => ((minutesOfDay(n.startTs) - 1080 + 1440) % 1440))
    .map((m) => (m > 720 ? m - 1440 : m));
  const avg = Math.round(total / rows.length);
  const sd = onsets.length >= 2 ? stddev(onsets) : null;
  const flag = avg < 360 ? 'debt' : sd != null && sd > 45 ? 'watch' : avg < 390 ? 'watch' : 'good';
  return {
    nights: rows.length,
    avg_sleep_min: avg,
    deep_pct: total ? Math.round((sum('deep') / total) * 100) : null,
    rem_pct: total ? Math.round((sum('rem') / total) * 100) : null,
    avg_awake_min: Math.round((sum('awake') / rows.length) * 10) / 10,
    bedtime_consistency_sd_min: sd,
    sleep_quality_flag: flag,
  };
}

/** 3:1 load waves, tightened to 2:1 after a rough block. */
function waveState(store, device, weekStartIso, { sleep14Min, soreness }) {
  const tight =
    (sleep14Min != null && sleep14Min < 360) ||
    (soreness != null && Number(soreness) >= 3);
  const loadWeeks = tight ? 2 : 3;
  const rows = store
    .readAll('planner_wave', device)
    .filter((r) => r.week_start && r.week_start < weekStartIso)
    .sort((a, b) => (a.week_start < b.week_start ? -1 : 1));
  let count = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].is_valley_week) break;
    count++;
  }
  const waveWeek = count + 1;
  return {
    wave_pattern: tight ? '2:1' : '3:1',
    wave_week: waveWeek,
    load_weeks: loadWeeks,
    is_valley_week: waveWeek > loadWeeks,
  };
}

/** Deterministic fueling/caffeine policy from weight + sleep state. */
function ergogenicPolicy({ weightKg, sleepDebt, easyOnly, prefs }) {
  const enabled = prefs.caffeine_enabled !== false;
  const cutoff = Math.max(0, Math.min(23, Number(prefs.caffeine_cutoff_hour ?? 12)));
  const mg = weightKg ? Math.min(350, Math.round(weightKg * 3)) : null;
  return {
    carb_fueling: {
      enabled: prefs.fueling_cues_enabled !== false,
      fuel_runs_min: 60,
      note:
        'Carbs/isotonic gel for runs >= 60-75 min and race day; practise race fueling on Peak long runs.',
    },
    caffeine: {
      enabled,
      mg_per_kg: 3,
      optional_dose_mg: enabled ? mg : null,
      hard_cap_mg: 350,
      cutoff_hour: cutoff,
      allowed_slots: ['morning'],
      allowed_intensities: ['threshold', 'interval', 'long_easy', 'race'],
      blocked_reason: !enabled
        ? 'disabled'
        : easyOnly
          ? 'easy_only'
          : sleepDebt
            ? 'sleep_debt'
            : null,
    },
    evidence:
      'No exogenous ketones or unproven supplements. Caffeine is optional, never mandatory, and never an untested race-day dose.',
  };
}

function caffeineAllowed(policy, session, { valley = false } = {}) {
  const c = policy?.caffeine || {};
  if (!c.enabled || valley || c.blocked_reason) return false;
  if (session?.slot !== 'morning') return false;
  return (c.allowed_intensities || []).includes(session?.intensity);
}

/** Session-shaped wrappers used by the planner and the validator. */
function sessionCaffeineAllowed(slot, intensity, { policy, valley = false } = {}) {
  return caffeineAllowed(policy, { slot, intensity }, { valley });
}

/** One-line fueling cue for runs >= the policy threshold (and race day). */
function fuelingCue(slot, intensity, minutes, { policy, valley = false } = {}) {
  const carb = policy?.carb_fueling;
  if (!carb || carb.enabled === false || valley) return null;
  const heavy = ['threshold', 'interval', 'long_easy', 'race'].includes(intensity);
  if (!heavy && intensity !== 'race') return null;
  if (Number(minutes) < carb.fuel_runs_min && intensity !== 'race') return null;
  const caf = policy?.caffeine || {};
  const note =
    sessionCaffeineAllowed(slot, intensity, { policy, valley }) && caf.optional_dose_mg
      ? ` · optional caffeine ${caf.optional_dose_mg} mg, before start`
      : '';
  return `Carbs: 30-60 g/h isotonic gel from 45-60 min${note}`;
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

  let intensityGate = painGate ? 'easy_only' : 'normal';
  const phase = racePhase(ctx.daysToRace);
  // Periodisation overrides the generic cap. A race is a fixed commitment, so
  // race-week limits only the training around it.
  const block = ctx.block_phase || 'base';
  const wave = ctx.wave || null;
  const pm = ctx.previous_month || {};
  const avg4 = Number(pm.avg_km_4w) || avg;
  const baseCap = cap;
  let nonRaceCap = null;
  let lowerBody = 'progression';
  if (block === 'recovery') {
    cap = Math.max(4, Math.round(avg4 * 0.5 * 10) / 10);
    intensityGate = 'easy_only';
    lowerBody = 'drop';
  } else if (block === 'race_week') {
    nonRaceCap = Math.max(3, Math.round(baseCap * 0.4 * 10) / 10);
    cap = nonRaceCap;
    lowerBody = 'drop';
  } else if (block === 'prep_taper') {
    cap = Math.max(4, Math.round(baseCap * 0.7 * 10) / 10);
    lowerBody = 'drop';
  } else if (block === 'peak') {
    cap = Math.round(Math.min(baseCap * 1.1, Math.max(avg4, baseCap) * 1.15) * 10) / 10;
    lowerBody = 'maintenance';
  } else if (block === 'build') {
    if (pm.needs_absorption_week) {
      cap = Math.max(4, Math.round(avg4 * 0.8 * 10) / 10);
    }
    lowerBody = 'maintenance';
  }
  // A planned valley is a 20-25% cut even when TSB looks fresh: adaptation is
  // where the block is absorbed, and it is what makes an N=1 trial readable.
  if (
    wave?.is_valley_week &&
    (block === 'base' || block === 'build' || block === 'peak')
  ) {
    cap = Math.max(4, Math.round(cap * 0.78 * 10) / 10);
  }
  const lockedRestDays = (prefs.rest_days || []).filter((d) => DAYS.includes(d));
  // Rest is a contract, not a suggestion: at least min_rest_days full rest
  // days, and locked rest days can only raise that floor.
  const minRestDays = Math.max(
    1,
    Math.min(3, Math.round(Number(prefs.min_rest_days) || 1)),
  );
  const restTarget = Math.max(lockedRestDays.length, minRestDays);
  const activeDays = Math.max(1, 7 - restTarget);
  let qualityDays = (prefs.quality_days || [])
    .filter((d) => DAYS.includes(d))
    .filter((d) => !lockedRestDays.includes(d));
  if (wave?.is_valley_week) qualityDays = qualityDays.slice(0, 1);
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
  let runsCap = Math.min(
    Math.max(Number(prefs.runs_per_week) || 4, 2),
    6,
    activeDays,
  );
  // Race week: the race is one run; only short shakeouts fit the reduced cap.
  if (nonRaceCap != null) {
    // Race day counts as one run; the rest are easy shakeouts.
    runsCap = Math.max(2, Math.min(3, runsCap));
  }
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
    block_phase: block,
    lower_body_strength: lowerBody,
    non_race_km_cap: nonRaceCap,
    target_event: ctx.target_event || null,
    aimed_race_pace: ctx.aimed_race_pace || null,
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
    wave,
    sleep_quality: ctx.current_week?.sleep_quality || null,
    ergogenic_policy: ergogenicPolicy({
      weightKg: ctx.weight_kg,
      sleepDebt:
        ctx.current_week?.sleep_quality?.sleep_quality_flag === 'debt' ||
        (ctx.sleep14_min != null && ctx.sleep14_min < 360),
      easyOnly: intensityGate === 'easy_only',
      prefs,
    }),
    pm_finish_by: minutesToHHMM(
      (hhmmToMinutes(prefs.target_bedtime || '23:00') ?? 1380) - 165,
    ),
    target_bedtime: prefs.target_bedtime || '23:00',
    target_wake_time: prefs.target_wake_time || '06:30',
    running_iq: ctx.running_iq || null,
    // Rest days remove slots, so the achievable counts shrink with them. Heavy
    // strength needs its own day or a hard run day (hard days hard).
    runs_per_week: runsCap,
    calisthenics_per_week:
      lowerBody === 'drop'
        ? 0
        : Math.min(
            Math.max(Number(prefs.calisthenics_per_week) || 3, 0),
            5,
            // AM/PM split lets strength pair on a run day in the other slot,
            // so the old standalone-only cap no longer applies.
            prefs.am_pm_split !== false
              ? activeDays
              : Math.max(0, activeDays - runsCap + calHostDays.length),
          ),
  };
}

module.exports = {
  DAYS,
  buildContext,
  computeEnvelope,
  nextMonday,
  racePhase,
  blockPhase,
  isoDate,
  isValidIsoDate,
  parseCustomRule,
  sleepQualityStats,
  waveState,
  ergogenicPolicy,
  caffeineAllowed,
  sessionCaffeineAllowed,
  fuelingCue,
  minutesToHHMM,
  hhmmToMinutes,
};
