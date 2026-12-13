/**
 * hua-node analytics engine (WP-10).
 *
 * Computes 7d vs 28d baselines, Readiness score with transparent components,
 * sleep efficiency, training load, and plain-language contextual callouts.
 * Zero external dependencies.
 */
'use strict';

const store = require('./health-store');
const S = require('./science');

function avg(arr) {
  if (!arr.length) return null;
  return Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

const TZ_OFFSET_S = 8 * 3600;
const localDay = (ts) =>
  new Date((Number(ts) + TZ_OFFSET_S) * 1000).toISOString().slice(0, 10);

function handleAnalytics(q, opts = {}) {
  const device = q.get('device') || 'default';
  const days = clamp(Number(q.get('days') || 30), 7, 90);
  const nowSec = Math.floor(Date.now() / 1000);
  const cutoff28 = nowSec - 28 * 86400;
  const cutoff7 = nowSec - 7 * 86400;
  const cutoffRange = nowSec - days * 86400;

  const samples = store
    .dedupeBy(
      store.readAll('samples', device).filter((r) => r.ts >= cutoffRange),
      (r) => r.ts
    )
    .sort((a, b) => a.ts - b.ts);

  const totals = store.dedupeBy(store.readAll('totals', device), (r) => r.day);
  const stages = store
    .dedupeBy(
      store.readAll('sleep_stages', device).filter((r) => r.ts >= cutoffRange),
      (r) => r.ts
    )
    .sort((a, b) => a.ts - b.ts);
  const workouts = store
    .dedupeBy(
      store.readAll('workouts', device).filter((r) => r.startTime >= cutoff28),
      (r) => r.number || r.startTime
    )
    .sort((a, b) => a.startTime - b.startTime);

  // Per-day rollup
  const byDay = new Map();
  for (const s of samples) {
    const day = localDay(s.ts);
    let d = byDay.get(day);
    if (!d) {
      d = {
        day,
        steps: 0,
        calories: 0,
        distance: 0,
        hrs: [],
        rhrs: [],
        spo2s: [],
      };
      byDay.set(day, d);
    }
    d.steps += s.steps || 0;
    d.calories += s.calories || 0; // raw: minute samples are milli-kcal
    d.distance += s.distance || 0;
    if (s.hr > 0) d.hrs.push(s.hr);
    if (s.rhr > 0) d.rhrs.push(s.rhr);
    if (s.spo2 > 0) d.spo2s.push(s.spo2);
  }
  // Merge daily totals when higher than sample sum
  for (const t of totals) {
    const d = byDay.get(t.day);
    if (d && t.steps > d.steps) {
      d.steps = t.steps;
      d.totalsKcal = Math.max(d.totalsKcal || 0, t.calories || 0);
      d.distance = Math.max(d.distance, t.distance || 0);
    } else if (!d && t.day) {
      byDay.set(t.day, {
        day: t.day,
        steps: t.steps || 0,
        calories: 0,
        totalsKcal: t.calories || 0,
        distance: t.distance || 0,
        hrs: [],
        rhrs: [],
        spo2s: [],
      });
    }
  }

  const daily = [...byDay.values()]
    .map((d) => ({
      day: d.day,
      steps: d.steps,
      // Totals rows are already kcal; sample rows are milli-kcal.
      calories: d.totalsKcal ?? Math.round((d.calories || 0) / 1000),
      distance: d.distance,
      hrAvg: d.hrs.length ? Math.round(avg(d.hrs)) : null,
      hrMin: d.hrs.length ? Math.min(...d.hrs) : null,
      hrMax: d.hrs.length ? Math.max(...d.hrs) : null,
      rhr: d.rhrs.length ? Math.round(avg(d.rhrs)) : null,
      spo2Avg: d.spo2s.length ? Math.round(avg(d.spo2s)) : null,
      spo2Min: d.spo2s.length ? Math.min(...d.spo2s) : null,
    }))
    .sort((a, b) => (a.day < b.day ? -1 : 1));

  // Baselines: 7d vs 28d, both ending yesterday. Including today made the
  // comparison read "+0 vs 28d avg" whenever today's only sample stood in for
  // the whole window.
  const todayStartSec = Math.floor(
    (Date.parse(localDay(nowSec) + 'T00:00:00+08:00')) / 1000,
  );
  const s7 = samples.filter((s) => s.ts >= cutoff7 && s.ts < todayStartSec);
  const s28 = samples.filter((s) => s.ts >= cutoff28 && s.ts < todayStartSec);

  const rhrVals7 = s7.filter((s) => s.rhr > 0).map((s) => s.rhr);
  const rhrVals28 = s28.filter((s) => s.rhr > 0).map((s) => s.rhr);
  // A baseline needs distinct days, not rows: minute samples all repeat the
  // same daily value, which made "+0 vs 28d avg" compare a day to itself.
  const rhrDays = (rows) => new Set(rows.filter((s) => s.rhr > 0).map((s) => localDay(s.ts))).size;
  const rhr7 = rhrDays(s7) >= 2 ? avg(rhrVals7) : null;
  const rhr28 = rhrDays(s28) >= 7 ? avg(rhrVals28) : null;
  const spo2Vals7 = s7.filter((s) => s.spo2 > 0).map((s) => s.spo2);
  const spo2Avg7 = avg(spo2Vals7);
  const spo2Min7 = spo2Vals7.length ? Math.min(...spo2Vals7) : null;
  const hrVals7 = s7.filter((s) => s.hr > 0).map((s) => s.hr);

  const dayCut7 = localDay(cutoff7);
  const d7 = daily.filter((d) => d.day >= dayCut7);
  const avgSteps7d = d7.length ? Math.round(avg(d7.map((d) => d.steps)) || 0) : 0;
  // One week of data must not pose as a 28-day baseline.
  const avgSteps28d =
    daily.length >= 14 ? Math.round(avg(daily.map((d) => d.steps)) || 0) : null;

  // Sleep history: group contiguous stage minutes into nights (gap > 90 min),
  // named by wake-up morning (UTC+8). Resolve stage from raw status byte when
  // present so older rows written with the shifted table self-heal.
  const STAGE_BY_STATUS = { 1: 'light', 2: 'rem', 3: 'deep', 4: 'awake', 5: 'light' };
  const TZ_OFFSET_S = 8 * 3600;
  const NIGHT_GAP_S = 90 * 60;
  const rawNights = [];
  for (const st of stages) {
    const last = rawNights[rawNights.length - 1];
    if (last && st.ts - last.endTs <= NIGHT_GAP_S) {
      last.endTs = st.ts;
      last.rows.push(st);
    } else {
      rawNights.push({ startTs: st.ts, endTs: st.ts, rows: [st] });
    }
  }
  const sleepNights = rawNights.map((n) => {
    const c = { deep: 0, light: 0, rem: 0, awake: 0 };
    for (const st of n.rows) {
      const name = STAGE_BY_STATUS[Number(st.status)] || st.name;
      if (name === 'deep') c.deep++;
      else if (name === 'light') c.light++;
      else if (name === 'rem') c.rem++;
      else if (name === 'awake') c.awake++;
    }
    const asleep = c.deep + c.light + c.rem;
    const tib = asleep + c.awake;
    return {
      date: new Date((n.endTs + 60 + TZ_OFFSET_S) * 1000).toISOString().slice(0, 10),
      startTs: n.startTs,
      endTs: n.endTs,
      ...c,
      asleep,
      efficiency: tib > 0 ? Math.round((asleep / tib) * 100) : null,
    };
  });
  const latestNight = sleepNights.length ? sleepNights[sleepNights.length - 1] : null;
  const recentNights7 = sleepNights.filter((n) => n.endTs >= cutoff7);
  const sleepCounts = latestNight
    ? { deep: latestNight.deep, light: latestNight.light, rem: latestNight.rem, awake: latestNight.awake }
    : { deep: 0, light: 0, rem: 0, awake: 0 };
  const totalSleepMin = latestNight ? latestNight.asleep : 0;
  const sleepMinutes7dAvg = recentNights7.length
    ? Math.round(recentNights7.reduce((s, n) => s + n.asleep, 0) / recentNights7.length)
    : totalSleepMin;
  const sleepEfficiency = latestNight ? latestNight.efficiency : null;

  // Workouts 7d vs 28d
  const w7 = workouts.filter((w) => w.startTime >= cutoff7);
  const load7 = w7.reduce((sum, w) => sum + (w.workoutLoad || Math.round((w.duration || 0) / 60)), 0);
  const load28WeeklyAvg = workouts.length
    ? Math.round(workouts.reduce((sum, w) => sum + (w.workoutLoad || Math.round((w.duration || 0) / 60)), 0) / 4)
    : 0;
  // ACWR needs a real chronic window. With one or two runs it produced values
  // like 4.0, which then drove a -10 "training load" readiness penalty - a
  // number with no meaning. Require >=21 days of history and >=4 workouts.
  const firstWorkoutS = workouts.reduce(
    (m, w) => (m === 0 || w.startTime < m ? w.startTime : m),
    0
  );
  const historyDays = firstWorkoutS ? (nowSec - firstWorkoutS) / 86400 : 0;
  const enoughHistory = historyDays >= 21 && workouts.length >= 4;
  const acwr = enoughHistory && load28WeeklyAvg > 0
    ? Math.round((load7 / load28WeeklyAvg) * 100) / 100
    : null;
  const tsb = enoughHistory
    ? Math.round((load28WeeklyAvg - load7) * 10) / 10
    : null;
  const formLabel = tsb == null ? 'Building baseline' : tsb > 10 ? 'Fresh' : tsb >= -10 ? 'Optimal' : 'Fatigued';

  // ---------- Physiological Math: Karvonen HR Zones + Uth VO2 Max ----------
  const allHrs = samples.filter((s) => s.hr > 35 && s.hr < 230).map((s) => s.hr);
  const obsHrMax = allHrs.length ? Math.max(...allHrs) : 0;
  const workoutHrMax = workouts.reduce((m, w) => Math.max(m, w.maxHeartRate || 0), 0);
  const hrMax = Math.max(185, obsHrMax, workoutHrMax);
  const rhrEff = Math.round(rhr7 || (allHrs.length ? Math.min(...allHrs) : 60));
  const hrr = Math.max(40, hrMax - rhrEff);
  const karvonenZones = [
    Math.round(rhrEff + 0.5 * hrr),
    Math.round(rhrEff + 0.6 * hrr),
    Math.round(rhrEff + 0.7 * hrr),
    Math.round(rhrEff + 0.8 * hrr),
    Math.round(rhrEff + 0.9 * hrr),
    hrMax,
  ];
  const zoneMinutes = { z1: 0, z2: 0, z3: 0, z4: 0, z5: 0 };
  for (const h of allHrs) {
    if (h < karvonenZones[1]) zoneMinutes.z1++;
    else if (h < karvonenZones[2]) zoneMinutes.z2++;
    else if (h < karvonenZones[3]) zoneMinutes.z3++;
    else if (h < karvonenZones[4]) zoneMinutes.z4++;
    else zoneMinutes.z5++;
  }
  // The card labels this window 7d; samples span up to 30d, so compute it
  // separately instead of mislabelling a month as a week.
  const zoneMinutes7d = { z1: 0, z2: 0, z3: 0, z4: 0, z5: 0 };
  for (const samp of s7) {
    const h = samp.hr;
    if (!(h > 35 && h < 230)) continue;
    if (h < karvonenZones[1]) zoneMinutes7d.z1++;
    else if (h < karvonenZones[2]) zoneMinutes7d.z2++;
    else if (h < karvonenZones[3]) zoneMinutes7d.z3++;
    else if (h < karvonenZones[4]) zoneMinutes7d.z4++;
    else zoneMinutes7d.z5++;
  }

  // Two different things used to share one key: the Uth-Sørensen resting-HR
  // estimate and the run-calibrated VDOT. Keep VDOT as vo2 when the caller has
  // it, and publish the estimate under its own name.
  const vo2MaxUth = Math.round(15.3 * (hrMax / Math.max(38, rhrEff)) * 10) / 10;
  const vo2Max = opts.vdot ? Math.round(Number(opts.vdot) * 10) / 10 : vo2MaxUth;

  // ---------- Race predictions ----------
  // One model only: run-calibrated VDOT (science.predictRaces) or the PMC
  // predictions when the caller passes them. The old best-workout-speed base
  // could claim a 1:40 half while PMC said 2:19 for the same athlete.
  let preds = opts.predictions && opts.predictions['5k'] ? opts.predictions : null;
  if (!preds) {
    let vdot = opts.vdot;
    if (!vdot) {
      try {
        vdot = require('./endurance-store').getProfile().vdot.current_vdot;
      } catch (_) {
        vdot = null;
      }
    }
    const set = S.predictRaces({ vdot: vdot || 30.8 });
    preds = {
      '5k': set.times['5k'].seconds,
      '10k': set.times['10k'].seconds,
      '15k': set.times['15k'].seconds,
      hm: set.times.hm.seconds,
      fm: set.times.m.seconds,
    };
  }
  const fmtTime = (sec) => {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return h > 0
      ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${m}:${String(s).padStart(2, '0')}`;
  };
  const pred5k = preds['5k'];
  const pred10k = preds['10k'];
  const pred15k = preds['15k'];
  const predHalf = preds.hm;
  const predMarathon = preds.fm;
  // Event ETA uses the same 5K anchor and Riegel 1.06.
  const predictSec = (targetM) => Math.round(pred5k * Math.pow(targetM / 5000, 1.06));

  // ---------- Upcoming Events ----------
  const eventsRaw = store.dedupeBy(store.readAll('events', device), (e) => e.id);
  const nowDayMs = new Date().setHours(0, 0, 0, 0);
  const events = eventsRaw
    .filter((e) => !e.deleted)
    .map((e) => {
      const targetMs = Date.parse(e.date || '') || nowDayMs;
      const daysLeft = Math.ceil((targetMs - nowDayMs) / 86400000);
      const distM = Math.max(1000, Math.round((e.distanceKm || 5) * 1000));
      const estSec = predictSec(distM);
      return {
        id: e.id,
        name: e.name,
        date: e.date,
        distanceKm: e.distanceKm || 5,
        targetMin: e.targetMin || null,
        daysLeft,
        predictedTime: fmtTime(estSec),
        predictedMin: Math.round(estSec / 60),
      };
    })
    .sort((a, b) => a.daysLeft - b.daysLeft);

  // Readiness Score (0-100) with transparent components
  let score = 75;
  const components = [];

  if (rhr7 != null && rhr28 != null) {
    const delta = Math.round((rhr7 - rhr28) * 10) / 10;
    const adj = clamp(Math.round(-delta * 2.5), -15, 10);
    score += adj;
    components.push({
      name: 'Resting HR',
      impact: adj,
      detail: `${rhr7} bpm (${delta >= 0 ? '+' : ''}${delta} vs 28d avg ${rhr28})`,
    });
  } else if (rhr7 != null) {
    components.push({ name: 'Resting HR', impact: 0, detail: `${rhr7} bpm (building 28d baseline)` });
  }

  if (totalSleepMin > 0) {
    const adj = totalSleepMin >= 420 ? 10 : totalSleepMin >= 360 ? 0 : -12;
    score += adj;
    components.push({
      name: 'Sleep',
      impact: adj,
      detail: `${Math.floor(totalSleepMin / 60)}h ${totalSleepMin % 60}m (${sleepEfficiency ?? '-'}% eff)`,
    });
  }

  if (spo2Min7 != null) {
    const adj = spo2Min7 < 90 ? -15 : spo2Min7 < 94 ? -5 : 5;
    score += adj;
    components.push({
      name: 'SpO2',
      impact: adj,
      detail: `avg ${spo2Avg7}% (min ${spo2Min7}%)`,
    });
  }

  if (acwr != null) {
    const adj = acwr > 1.5 ? -10 : acwr >= 0.8 && acwr <= 1.3 ? 5 : 0;
    score += adj;
    components.push({
      name: 'Training Load',
      impact: adj,
      detail: `ACWR ${acwr} (7d load ${load7})`,
    });
  }

  score = clamp(Math.round(score), 10, 100);
  // Never publish a confident score with zero recovery telemetry.
  const hasRecovery = (rhr7 != null && rhr28 != null) || totalSleepMin > 0 || spo2Min7 != null;
  const readiness = hasRecovery
    ? { score, label: score >= 80 ? 'Optimal' : score >= 60 ? 'Ready' : score >= 40 ? 'Moderate' : 'Recover', components }
    : { score: null, label: 'No data', components };

  // Plain-language callouts
  const insights = [];
  if (rhr7 != null && rhr28 != null && rhr7 - rhr28 >= 4) {
    insights.push({
      level: 'warn',
      title: 'Elevated Resting HR',
      detail: `7d RHR is ${rhr7} bpm (+${Math.round(rhr7 - rhr28)} above 28d baseline ${rhr28}). Consider lighter recovery today.`,
    });
  }
  if (spo2Min7 != null && spo2Min7 < 92) {
    insights.push({
      level: 'warn',
      title: 'Low SpO2 Reading',
      detail: `SpO2 dipped to ${spo2Min7}% in the last 7 days (avg ${spo2Avg7}%).`,
    });
  } else if (spo2Avg7 != null) {
    insights.push({
      level: 'good',
      title: 'Healthy Blood Oxygen',
      detail: `7d SpO2 averages ${spo2Avg7}% (min ${spo2Min7}%).`,
    });
  }
  if (avgSteps7d > 0) {
    const diff = avgSteps7d - avgSteps28d;
    insights.push({
      level: diff >= 0 ? 'good' : 'info',
      title: `Daily Activity: ${avgSteps7d.toLocaleString()} steps/day`,
      detail: avgSteps28d > 0
          ? `${diff >= 0 ? '+' : ''}${diff} steps/day vs ${days}d average (${avgSteps28d.toLocaleString()}).`
          : `Tracked across ${d7.length} active day(s).`,
    });
  }
  if (totalSleepMin === 0) {
    insights.push({
      level: 'info',
      title: 'Sleep Data Pending',
      detail: 'Wear Band 11 Pro overnight with TruSleep enabled to unlock sleep debt & stage analysis.',
    });
  }
  if (acwr != null && acwr > 1.5) {
    insights.push({
      level: 'warn',
      title: 'High Training Spike',
      detail: `Acute-to-chronic workload ratio is ${acwr} (>1.5). Mix in an easy recovery day.`,
    });
  }

  return {
    device,
    days,
    readiness,
    baselines: {
      avgSteps7d,
      avgSteps28d,
      rhr7d: rhr7,
      rhr28d: rhr28,
      hrAvg7d: hrVals7.length ? Math.round(avg(hrVals7)) : null,
      hrMin7d: hrVals7.length ? Math.min(...hrVals7) : null,
      hrMax7d: hrVals7.length ? Math.max(...hrVals7) : null,
      spo2Avg7d: spo2Avg7,
      spo2Min7d: spo2Min7,
      sleepMinutes7d: sleepMinutes7dAvg,
      sleepEfficiency,
      workoutCount7d: w7.length,
      workoutDist7d: w7.reduce((a, w) => a + (w.distance || 0), 0),
      acwr,
    },
    sleepBreakdown: sleepCounts,
    sleepNights,
    physiology: {
      vo2Max,
      vo2_rhr_estimate: vo2MaxUth,
      hrMax,
      rhr: rhrEff,
      karvonenZones,
      zoneMinutes,
      zoneMinutes7d,
      atl7d: load7,
      ctl28d: load28WeeklyAvg,
      tsb,
      formLabel,
    },
    predictions: {
      pace5kSec: pred5k,
      t5k: fmtTime(pred5k),
      t10k: fmtTime(pred10k),
      t15k: fmtTime(pred15k),
      tHalf: fmtTime(predHalf),
      t10kSec: pred10k,
      tHalfSec: predHalf,
      tMarathon: fmtTime(predMarathon),
    },
    events,
    daily,
    insights,
  };
}

/**
 * Ready-to-render metric series so the app never aggregates numbers itself.
 *
 * period: today (hourly), 7d / 30d / all (daily).
 * metric: hr | spo2 | steps.
 *
 * Returns buckets for the range charts (min/avg/max) and a totals block
 * (min/avg/max/total/avgPerDay/best/goalHits/activeDays). Everything is
 * computed here from the stored band rows + totals, with local (UTC+8) days.
 */
function handleMetricSeries(q) {
  const device = q.get('device') || 'default';
  const metric = (q.get('metric') || 'hr').toLowerCase();
  const period = (q.get('period') || '7d').toLowerCase();
  if (!['hr', 'spo2', 'steps'].includes(metric)) {
    return { error: 'metric must be hr|spo2|steps' };
  }

  const samples = store.dedupeBy(store.readAll('samples', device), (r) => r.ts);
  const today = localDay(Math.floor(Date.now() / 1000));

  const pick = (s) => {
    if (metric === 'hr') return s.hr > 30 && s.hr < 230 ? s.hr : null;
    if (metric === 'spo2') return s.spo2 > 70 && s.spo2 <= 100 ? s.spo2 : null;
    return s.steps >= 0 ? s.steps : null; // steps are additive, not averaged
  };

  // ---- today: hourly buckets ------------------------------------------------
  if (period === 'today') {
    const buckets = [];
    const byHour = new Map();
    for (const s of samples) {
      if (localDay(s.ts) !== today) continue;
      const h = new Date((s.ts + TZ_OFFSET_S) * 1000).getUTCHours();
      const v = pick(s);
      if (v == null) continue;
      const b = byHour.get(h) || { vals: [], sum: 0 };
      b.vals.push(v);
      b.sum += v;
      byHour.set(h, b);
    }
    for (let h = 0; h < 24; h++) {
      const b = byHour.get(h);
      const label = `${String(h).padStart(2, '0')}h`;
      if (!b) {
        buckets.push({ label, detail: label, min: 0, avg: 0, max: 0, value: 0, n: 0 });
        continue;
      }
      const hourAvg = metric === 'steps' ? b.sum : Math.round(avg(b.vals));
      buckets.push({
        label,
        detail: label,
        min: metric === 'steps' ? b.sum : Math.round(Math.min(...b.vals)),
        avg: Math.round(hourAvg),
        max: metric === 'steps' ? b.sum : Math.round(Math.max(...b.vals)),
        value: Math.round(hourAvg),
      });
    }
    const vals = [...byHour.values()];
    const flat = vals.flatMap((v) => v.vals);
    const total = metric === 'steps' ? vals.reduce((a, v) => a + v.sum, 0) : flat.length;
    return {
      device,
      metric,
      period,
      day: today,
      buckets,
      totals: {
        min: flat.length ? Math.round(Math.min(...flat)) : null,
        avg: metric === 'steps' ? null : flat.length ? Math.round(avg(flat)) : null,
        max: flat.length ? Math.round(Math.max(...flat)) : null,
        total,
        count: flat.length,
        avg_per_day: null,
        best: metric === 'steps' ? Math.max(...buckets.map((b) => b.value), 0) : null,
        goal_hits: null,
        active_days: null,
      },
    };
  }

  // ---- daily buckets from the same rollup the dashboard uses ---------------
  const daysBack = period === '7d' ? 7 : period === '30d' ? 30 : 36500;
  // Strict local-calendar window: 7d = today-6 .. today (7 bars).
  const startDay = localDay(
    Math.floor(Date.now() / 1000) - (daysBack - 1) * 86400,
  );
  const daily = new Map();
  for (const s of samples) {
    if (period !== 'all' && localDay(s.ts) < startDay) continue;
    const d = localDay(s.ts);
    const v = pick(s);
    if (v == null) continue;
    const row = daily.get(d) || { vals: [], sum: 0 };
    row.vals.push(v);
    row.sum += v;
    daily.set(d, row);
  }
  const totalsRows = store.dedupeBy(store.readAll('totals', device), (r) => r.day);
  for (const t of totalsRows) {
    if (period !== 'all' && t.day < startDay) continue;
    if (metric === 'steps') {
      const row = daily.get(t.day) || { vals: [], sum: 0 };
      row.sum = Math.max(row.sum, t.steps || 0);
      daily.set(t.day, row);
    } else if (metric === 'hr' && !daily.has(t.day)) {
      daily.set(t.day, { vals: [], sum: 0 });
    }
  }

  const keys = [...daily.keys()].sort();
  const buckets = keys.map((d) => {
    const row = daily.get(d);
    const label = d.slice(5);
    if (metric === 'steps') {
      return { label, detail: d, min: row.sum, avg: row.sum, max: row.sum, value: row.sum };
    }
    const vals = row.vals;
    return {
      label,
      detail: d,
      min: vals.length ? Math.round(Math.min(...vals)) : 0,
      avg: vals.length ? Math.round(avg(vals)) : 0,
      max: vals.length ? Math.round(Math.max(...vals)) : 0,
      value: vals.length ? Math.round(avg(vals)) : 0,
    };
  });

  const flat = [...daily.values()].flatMap((r) => r.vals);
  const dailySums = [...daily.values()].map((r) => r.sum);
  return {
    device,
    metric,
    period,
    buckets,
    totals: {
      min: metric === 'steps' || !flat.length ? null : Math.round(Math.min(...flat)),
      avg: metric === 'steps' || !flat.length ? null : Math.round(avg(flat)),
      max: metric === 'steps' || !flat.length ? null : Math.round(Math.max(...flat)),
      total: metric === 'steps' ? dailySums.reduce((a, b) => a + b, 0) : flat.length,
      count: flat.length,
      // steps: mean of daily sums. hr/spo2: mean of the daily averages.
      avg_per_day: !keys.length
        ? null
        : metric === 'steps'
          ? Math.round(dailySums.reduce((a, b) => a + b, 0) / keys.length)
          : Math.round(
              avg(keys.map((k) => {
                const v = daily.get(k).vals;
                return v.length ? avg(v) : 0;
              }))
            ),
      best: metric === 'steps' ? Math.max(...dailySums, 0) : null,
      goal_hits: metric === 'steps'
        ? dailySums.filter((v) => v >= 8000).length
        : null,
      active_days: keys.length,
    },
  };
}


module.exports = { handleAnalytics, handleMetricSeries };
