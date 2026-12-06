/**
 * Risk & Phase engine — load guardrails, never an injury probability.
 *
 * Evidence anchors:
 *  - Frandsen, Nielsen et al., BJSM 2025;59:1203–1210 — single-session distance
 *    spike vs longest run in the preceding 30 days (excluding today, runs >=500 m).
 *  - Bosquet et al., MSSE 2007 — taper: 2 weeks, volume −41…−60%, intensity kept.
 *  - Foster 2001 — monotony/strain (scale-independent form used here).
 *  - Milewski 2014 — adolescent athlete sleep data, used only as a recovery guardrail.
 *  - van Poppel 2020 — previous injury is the strongest risk factor → self-report.
 *
 * TRIMP scale note: our load is Banister TRIMP (CTL ~16), not TSS (CTL 60–110),
 * so every threshold is either scale-relative (CTL fraction) or normalised.
 */
'use strict';

const S = require('./science');

const PHASES = ['recovery', 'race_week', 'taper', 'peak', 'detraining', 'build', 'base', 'maintenance'];

const DEFAULTS = {
  spikeAmber: 1.10,
  spikeRed: 1.30,
  spikeFloorKm: 5.0,
  spikeIgnoreBelowKm: 0.5, // ignore runs shorter than this when finding 30d max
  spikeTtlDays: 5,
  ctlRampMin: 3.0,
  ctlRampPct: 0.12,
  tsbAmberCtlFrac: 0.35,
  tsbAmberFloor: 10,
  tsbRedCtlFrac: 0.50,
  tsbRedFloor: 16,
  deepFatigueDays: 2,
  monotonyMax: 2.0,
  loadSpikeFactor: 1.25,
  sleepShortMin: 390, // 6.5 h single night
  sleepDebtMin: 420, // 7 h 14d average
  rhrSd: 1.0,
  hrvSd: 1.0,
  z2SharePct: 30,
  noEasyDays: 3,
  layoffDays: 10,
  layoffVolFrac: 0.70,
  taperWindow: [0.40, 0.60],
  racePeakDays: 21,
  taperDays: 14,
  raceWeekDays: 7,
  postRaceRecoveryDays: 14,
};

function pct(a, b) {
  return b ? (a / b) * 100 : 0;
}

function meanOf(arr) {
  const v = arr.filter((x) => x != null && Number.isFinite(x));
  return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
}

/**
 * Classify phase for `dayIdx` using strict precedence + 3-day slope hysteresis.
 */
function classifyPhase(days, dayIdx, goal, cfg) {
  const d = days[dayIdx];
  const pmc = d.pmc || {};
  const ctl = pmc.run_ctl || 0;
  const atl = pmc.run_atl || 0;
  const tsb = pmc.run_tsb != null ? pmc.run_tsb : ctl - atl;

  // 3-day smoothed CTL slope (/week)
  const slopeWindow = 3;
  const from = Math.max(0, dayIdx - slopeWindow);
  const ctlThen = days[from]?.pmc?.run_ctl ?? ctl;
  const ctlSlope = ((ctl - ctlThen) / Math.max(1, dayIdx - from)) * 7;

  const dateMs = Date.parse(`${d.date}T00:00:00Z`);
  const daysToRace = goal?.date ? Math.round((Date.parse(`${goal.date}T00:00:00Z`) - dateMs) / 86400000) : null;

  const reasons = [];
  const push = (r) => reasons.push(r);

  // 1. recovery — post-race window, or acute overload
  const recentRace = days
    .slice(Math.max(0, dayIdx - cfg.postRaceRecoveryDays), dayIdx + 1)
    .find((x) => x.is_race_effort);
  if (recentRace) {
    push(`post-race recovery since ${recentRace.date}`);
    return { phase: 'recovery', confidence: 'high', reasons, ctlSlope, daysToRace, tsb };
  }
  const tsbAmber = -Math.max(cfg.tsbAmberFloor, cfg.tsbAmberCtlFrac * ctl);
  if (tsb < tsbAmber && ctl > 5) {
    push(`TSB ${tsb.toFixed(1)} below ${tsbAmber.toFixed(1)} (${cfg.tsbAmberCtlFrac}×CTL)`);
    return { phase: 'recovery', confidence: 'medium', reasons, ctlSlope, daysToRace, tsb };
  }

  // 2. race week / taper / peak
  if (daysToRace != null) {
    if (daysToRace >= 0 && daysToRace <= cfg.raceWeekDays) {
      push(`${daysToRace} d to race`);
      return { phase: 'race_week', confidence: 'high', reasons, ctlSlope, daysToRace, tsb };
    }
    if (daysToRace > cfg.raceWeekDays && daysToRace <= cfg.taperDays) {
      push(`${daysToRace} d to race (taper window)`);
      return { phase: 'taper', confidence: 'high', reasons, ctlSlope, daysToRace, tsb };
    }
    if (daysToRace > cfg.taperDays && daysToRace <= cfg.racePeakDays) {
      push(`${daysToRace} d to race (peak window)`);
      return { phase: 'peak', confidence: 'high', reasons, ctlSlope, daysToRace, tsb };
    }
  }

  // 3. detraining — sustained CTL decay or layoff
  const lookback = days[Math.max(0, dayIdx - 28)];
  if (lookback?.pmc?.run_ctl >= 8 && ctl < lookback.pmc.run_ctl * 0.75) {
    push(`CTL ${ctl.toFixed(1)} < 75% of 28d-ago ${lookback.pmc.run_ctl.toFixed(1)}`);
    return { phase: 'detraining', confidence: 'medium', reasons, ctlSlope, daysToRace, tsb };
  }

  // 4. build / base / maintenance
  if (ctlSlope > 2) {
    push(`CTL slope +${ctlSlope.toFixed(1)}/wk`);
    return { phase: 'build', confidence: 'medium', reasons, ctlSlope, daysToRace, tsb };
  }
  if (ctl > 3) {
    push(`CTL stable at ${ctl.toFixed(1)}`);
    return { phase: 'base', confidence: 'low', reasons, ctlSlope, daysToRace, tsb };
  }
  return { phase: 'maintenance', confidence: 'low', reasons, ctlSlope, daysToRace, tsb };
}

/** Bosquet-style taper compliance from the last 3 full weeks vs the 3 weeks before. */
function taperStatus(days, dayIdx, cfg) {
  const week = (endIdx) => {
    let m = 0;
    for (let k = Math.max(0, endIdx - 6); k <= endIdx; k++) m += days[k].activity.run_distance_m || 0;
    return m;
  };
  const thisWeek = week(dayIdx);
  const prev3 = meanOf([
    week(Math.max(0, dayIdx - 7)),
    week(Math.max(0, dayIdx - 14)),
    week(Math.max(0, dayIdx - 21)),
  ]);
  if (!prev3) return { status: 'unknown', volume_change_pct: null, this_week_km: thisWeek / 1000 };
  const change = (thisWeek - prev3) / prev3;
  const [lo, hi] = cfg.taperWindow;
  const status = -change < lo ? 'under_tapered' : -change > hi ? 'over_tapered' : 'on_track';
  return {
    status,
    volume_change_pct: S.round(change * 100, 1),
    this_week_km: S.round(thisWeek / 1000, 1),
    prior_3w_avg_km: S.round(prev3 / 1000, 1),
  };
}

/** Longest single run in the preceding N days, excluding today, ignoring tiny runs. */
function longestRunBefore(days, dayIdx, lookbackDays, cfg) {
  let max = 0;
  for (let k = Math.max(0, dayIdx - lookbackDays); k < dayIdx; k++) {
    const d = days[k];
    for (const dist of d.run_distances_m || []) {
      if (dist >= cfg.spikeIgnoreBelowKm * 1000 && dist > max) max = dist;
    }
  }
  return max;
}

/**
 * Build the risk report for the final day of `days`.
 * `days` = daily_rollup days with added run_distances_m[] and annotation links.
 */
function computeRisk(days, ops = {}) {
  const cfg = { ...DEFAULTS, ...(ops.config || {}) };
  if (!Array.isArray(days) || !days.length) {
    return { as_of: null, phase: 'maintenance', confidence: 'low', risk_level: 'green', flags: [], inputs: {} };
  }
  const idx = days.length - 1;
  const d = days[idx];
  const pmc = d.pmc || {};
  const ctl = pmc.run_ctl || 0;
  const tsb = pmc.run_tsb != null ? pmc.run_tsb : ctl - (pmc.run_atl || 0);

  const phaseInfo = classifyPhase(days, idx, ops.goal || null, cfg);
  const flags = [];
  const add = (f) => flags.push(f);

  // ---- 1. Long-run spike (Frandsen/Nielsen 2025) + TTL ----
  const baseMax = longestRunBefore(days, idx, 30, cfg);
  const safeMaxKm = baseMax > 0 ? S.round((baseMax / 1000) * cfg.spikeAmber, 2) : null;
  let spikeActive = null;
  for (let back = 0; back < cfg.spikeTtlDays; back++) {
    const k = idx - back;
    if (k < 0) break;
    const dayDist = (days[k].run_distances_m || []).slice().sort((a, b) => b - a)[0] || 0;
    if (dayDist < cfg.spikeFloorKm * 1000) continue;
    const ref = longestRunBefore(days, k, 30, cfg);
    if (ref <= 0) continue;
    const ratio = dayDist / ref;
    if (ratio >= cfg.spikeAmber) {
      const red = ratio >= cfg.spikeRed;
      const decayed = back >= 3;
      spikeActive = {
        id: 'long_run_spike',
        grade: decayed && red ? 'amber' : red ? 'red' : 'amber',
        title: decayed ? 'Long-run spike (recovering)' : 'Long-run spike',
        detail:
          `${S.round(dayDist / 1000, 1)} km was ${S.round((ratio - 1) * 100, 0)}% longer than the ` +
          `previous 30-day max (${S.round(ref / 1000, 1)} km) on ${days[k].date}`,
        evidence: 'Frandsen, Nielsen et al., BJSM 2025;59:1203–1210',
        days_since: back,
      };
      break;
    }
  }
  if (spikeActive) add(spikeActive);

  // ---- 2. CTL ramp (scale-relative) ----
  const rampLimit = Math.max(cfg.ctlRampMin, cfg.ctlRampPct * ctl);
  if (phaseInfo.ctlSlope > rampLimit && ctl > 5) {
    add({
      id: 'ctl_ramp',
      grade: 'amber',
      title: 'Fast fitness ramp',
      detail: `CTL +${phaseInfo.ctlSlope.toFixed(1)}/wk exceeds ${rampLimit.toFixed(1)} (12% of CTL)`,
      evidence: 'load progression guardrail (scale-relative, TRIMP)',
    });
  }

  // ---- 3. Deep fatigue (scale-relative TSB) ----
  const amberLimit = -Math.max(cfg.tsbAmberFloor, cfg.tsbAmberCtlFrac * ctl);
  const redLimit = -Math.max(cfg.tsbRedFloor, cfg.tsbRedCtlFrac * ctl);
  let deepDays = 0;
  for (let k = idx; k >= Math.max(0, idx - cfg.deepFatigueDays + 1); k--) {
    const t = days[k].pmc?.run_tsb ?? 0;
    if (t <= amberLimit) deepDays++;
  }
  if (tsb <= redLimit && ctl > 5) {
    add({
      id: 'deep_fatigue',
      grade: 'red',
      title: 'Deep fatigue',
      detail: `TSB ${tsb.toFixed(1)} below ${redLimit.toFixed(1)} (55% of CTL)`,
      evidence: 'Banister PMC, scale-relative',
    });
  } else if (deepDays >= cfg.deepFatigueDays) {
    add({
      id: 'deep_fatigue',
      grade: 'amber',
      title: 'Sustained fatigue',
      detail: `TSB below ${amberLimit.toFixed(1)} for ${deepDays} days`,
      evidence: 'Banister PMC, scale-relative',
    });
  }

  // ---- 4. Monotony / load spike (scale-independent) ----
  const load7 = (() => {
    let s = 0;
    for (let k = Math.max(0, idx - 6); k <= idx; k++) s += days[k].load?.total_load || 0;
    return s;
  })();
  const avg28Week = (() => {
    let s = 0;
    let n = 0;
    for (let k = Math.max(0, idx - 27); k <= idx; k++) {
      s += days[k].load?.total_load || 0;
      n++;
    }
    return n ? (s / n) * 7 : 0;
  })();
  const monotony = pmc.monotony_7d ?? 0;
  if (monotony > cfg.monotonyMax && avg28Week > 0 && load7 > cfg.loadSpikeFactor * avg28Week) {
    add({
      id: 'monotony_strain',
      grade: 'amber',
      title: 'Monotonous load spike',
      detail: `Monotony ${monotony.toFixed(2)} and 7d load ${Math.round(load7)} is ` +
        `${(load7 / avg28Week).toFixed(2)}× the 28d weekly average`,
      evidence: 'Foster 2001, scale-independent form',
    });
  }

  // ---- 5. Sleep debt ----
  const sleepVals = [];
  for (let k = Math.max(0, idx - 13); k <= idx; k++) {
    const tst = days[k].recovery?.sleep?.tst_min;
    if (tst != null) sleepVals.push(tst);
  }
  const avgTst = meanOf(sleepVals);
  const last3 = [0, 1, 2].map((b) => days[idx - b]?.recovery?.sleep?.tst_min ?? null);
  if (avgTst != null && avgTst < cfg.sleepDebtMin) {
    add({
      id: 'sleep_debt',
      grade: 'amber',
      title: 'Sleep debt',
      detail: `14-night average ${Math.round(avgTst / 60)}h ${Math.round(avgTst % 60)}m`,
      evidence: 'Milewski 2014 (adolescent athlete data, used as recovery guardrail)',
    });
  } else if (last3.filter((v) => v != null && v < cfg.sleepShortMin).length >= 2) {
    add({
      id: 'short_sleep',
      grade: 'amber',
      title: 'Short sleep',
      detail: '2 of the last 3 nights below 6.5 h',
      evidence: 'Milewski 2014 (recovery guardrail)',
    });
  }

  // ---- 6. Nocturnal RHR / HRV (SWC) ----
  const rhr = d.recovery?.nocturnal_rhr_bpm;
  const rhrMean = d.recovery?.rhr_60d_mean;
  const rhrSd = Math.max(1, d.recovery?.rhr_60d_sd || 1.5);
  if (rhr != null && rhrMean != null) {
    let elevated = 0;
    for (let k = Math.max(0, idx - 2); k <= idx; k++) {
      const v = days[k].recovery?.nocturnal_rhr_bpm;
      const m = days[k].recovery?.rhr_60d_mean;
      const sd = Math.max(1, days[k].recovery?.rhr_60d_sd || 1.5);
      if (v != null && m != null && v > m + cfg.rhrSd * sd) elevated++;
    }
    if (elevated >= 3) {
      add({
        id: 'rhr_elevated',
        grade: 'amber',
        title: 'Resting HR elevated',
        detail: `${rhr.toFixed(0)} bpm, above ${(rhrMean + cfg.rhrSd * rhrSd).toFixed(0)} for 3 days`,
        evidence: 'Plews 2013/14, Buchheit 2014 (SWC)',
      });
    }
  }
  const hrv7 = d.recovery?.hrv?.ln_rmssd_7d;
  if (hrv7 != null && d.recovery?.hrv?.swc_status === 'suppressed') {
    add({
      id: 'hrv_suppressed',
      grade: 'amber',
      title: 'HRV suppressed',
      detail: '7-day ln(rMSSD) below your 60-day corridor',
      evidence: 'Plews 2013/14 (SWC)',
    });
  }

  // ---- 7. Self-report: soreness / pain (strongest practical signal) ----
  const soreness = ops.soreness ?? null;
  const painSite = ops.pain_site ?? null;
  const injury = ops.injury || null;
  if (injury && !injury.resolved_at) {
    add({
      id: 'active_injury',
      grade: 'red',
      title: `Active injury${injury.site ? ` (${injury.site})` : ''}`,
      detail: `${injury.note || 'Logged'} · since ${injury.onset || 'unknown'}`,
      evidence: 'van Poppel 2020 — previous injury is the strongest risk factor',
    });
  } else if (painSite || (soreness != null && soreness >= 4)) {
    add({
      id: 'pain_report',
      grade: 'amber',
      title: painSite ? `Focal pain (${painSite})` : 'High soreness',
      detail: painSite
        ? `Reported at ${painSite}${soreness != null ? `, soreness ${soreness}/5` : ''}`
        : `Soreness ${soreness}/5 on the last run`,
      evidence: 'van Poppel 2020 — symptom self-report',
    });
  }

  // ---- 8. No easy day (hard days in the last 7, none easy) ----
  const lt1 = ops.lt1_hr_bpm || null;
  let hardDays = 0;
  let easyDays = 0;
  for (let k = Math.max(0, idx - 6); k <= idx; k++) {
    const z = days[k].load?.seiler_zones_s || {};
    const total = (z.z1_easy || 0) + (z.z2_moderate || 0) + (z.z3_hard || 0);
    const hard = (z.z2_moderate || 0) + (z.z3_hard || 0);
    if (total < 300) continue; // ignore <5 min of HR-tracked running
    if (pct(hard, total) > cfg.z2SharePct) hardDays++;
    else if ((z.z1_easy || 0) >= 300) easyDays++;
  }
  if (hardDays >= 2 && easyDays === 0) {
    add({
      id: 'no_easy_day',
      grade: 'amber',
      title: 'No easy day this week',
      detail: `${hardDays} hard day(s) in the last 7, no easy aerobic session`,
      evidence: 'Seiler 2010 — intensity distribution',
    });
  }

  // ---- 9. Return from layoff ----
  let gap = 0;
  for (let k = idx - 1; k >= 0; k--) {
    if ((days[k].activity.run_distance_m || 0) > 0) break;
    gap++;
    if (gap > 60) break;
  }
  if (gap >= cfg.layoffDays) {
    const preGapWeek = (() => {
      let s = 0;
      for (let k = Math.max(0, idx - gap - 7); k < idx - gap; k++) s += days[k].activity.run_distance_m || 0;
      return s;
    })();
    const thisWeek = (() => {
      let s = 0;
      for (let k = Math.max(0, idx - 6); k <= idx; k++) s += days[k].activity.run_distance_m || 0;
      return s;
    })();
    if (preGapWeek > 0 && thisWeek > preGapWeek * cfg.layoffVolFrac) {
      add({
        id: 'return_from_layoff',
        grade: 'amber',
        title: 'Fast return from layoff',
        detail: `${gap} days off, then ${S.round(thisWeek / 1000, 1)} km this week vs ` +
          `${S.round(preGapWeek / 1000, 1)} km before the break`,
        evidence: 'detraining guardrail',
      });
    }
  }

  // ---- Aggregate ----
  const reds = flags.filter((f) => f.grade === 'red').length;
  const ambers = flags.filter((f) => f.grade === 'amber').length;
  const level = reds > 0 ? 'red' : ambers >= 2 ? 'amber' : 'green';

  return {
    as_of: d.date,
    phase: phaseInfo.phase,
    phase_confidence: phaseInfo.confidence,
    phase_reasons: phaseInfo.reasons,
    days_to_race: phaseInfo.daysToRace,
    taper: phaseInfo.phase === 'taper' || phaseInfo.phase === 'race_week'
      ? taperStatus(days, idx, cfg)
      : null,
    risk_level: level,
    counts: { red: reds, amber: ambers },
    flags,
    safe_max_km_today: safeMaxKm,
    inputs: {
      ctl: S.round(ctl, 1),
      atl: S.round(pmc.run_atl || 0, 1),
      tsb: S.round(tsb, 1),
      ctl_slope_7d: S.round(phaseInfo.ctlSlope, 1),
      monotony_7d: S.round(monotony, 2),
      load_7d: Math.round(load7),
      load_28d_weekly_avg: Math.round(avg28Week),
      last_30d_max_run_km: baseMax ? S.round(baseMax / 1000, 2) : null,
      sleep_14d_avg_min: avgTst != null ? Math.round(avgTst) : null,
      lt1_hr_bpm: lt1,
      threshold_basis: 'TRIMP-relative (not TSS)',
    },
  };
}

module.exports = { computeRisk, classifyPhase, taperStatus, longestRunBefore, DEFAULTS, PHASES };
