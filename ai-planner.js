/**
 * Weekly AI training planner.
 *
 * Guardrails first (planner-guardrails.js), curated KB second, LLM third,
 * deterministic validator last. If no API key is configured, or the model keeps
 * breaking the envelope, a deterministic plan is produced instead - the feature
 * never invents training math.
 */
const https = require('https');
const fs = require('fs');
const path = require('path');
const store = require('./health-store');
const G = require('./planner-guardrails');
const C = require('./planner-guardrails');

const KB = `You are a running + calisthenics coach working inside strict,
server-computed guardrails.
VETTED PRINCIPLES (cite only these, by name):
1. Seiler 2010 - polarised endurance training: ~80% low intensity, ~20%
   threshold/high intensity; do not stack two hard days back to back.
2. Gabbett acute:chronic load - weekly volume grows <=10-15%; a TSB below -15
   or a sleep-debt week triggers a deload, not more intervals.
3. Concurrent training - heavy lower-body strength or plyometrics must be
   >=24 h from a quality run, or placed after the run on the same day
   ("hard days hard, easy days truly easy").
4. Silbernagel / Cook - focal tendon pain (Achilles, patellar): stop speedwork,
   keep easy aerobic volume, use progressive heavy-slow resistance and
   isometric holds; never "run through" pain above 3/5.
5. Milewski - sleep debt: trim intensity first, keep mobility and easy volume.
CALISTHENICS STYLE: skill and strength progressions, low reps, high quality:
planche lean / tuck planche, wall handstand + freestanding attempts, L-sit,
Bulgarian split squat (3-5 reps, weighted or tempo), weighted pull-ups,
pseudo-planche push-ups. No high-rep circuit burnouts unless asked.
RACE CALENDAR (season.events): every goal race with date, distance, target
   time and the goal pace it implies. Plan toward the nearest race: no long run
   or heavy lower body within 48 h, the day before easy or rest, race day is the
   week's one hard run. Later races set the block being built now - never ignore
   a race because it is months away.
LAST WEEK (last_week): what actually happened - km, longest run, rest days,
   sessions done vs planned. Start from reality: do not raise volume after a low
   week or a missed block, and say in coach_summary how the week was adapted.
THE ATHLETE'S OWN RULE (custom_rule): follow it for style and timing, but
   never at the cost of the guardrails.
RUNNING IQ (running_iq): double down on responder protocols; pivot away from
   neutral or high_cost protocols; never discard a confounded one without a
   retest; summarise the completed block's deltas in coach_summary on valley weeks.
WAVE (wave): the wave pattern is 3:1 (or 2:1 when the block was rough). A
   valley week cuts volume ~20-25% and lightens intensity even if TSB is fresh.
FUELING (ergogenic_policy): carbs/isotonic gel for runs >= 60-75 min and race
   day; practise race fueling on Peak long runs. Caffeine is optional, never
   mandatory, only for AM hard/long/race sessions, never on easy runs, PM
   sessions, valley weeks or during sleep debt, capped at the policy dose, and
   never a new untested race-day dose. Never recommend exogenous ketones or
   unproven supplements.
SLEEP (sleep_quality, target_bedtime, target_wake_time): every PM session
   carries finish_by, at least 2.5-3 h before the target bedtime. When sleep
   quality is watch/debt or bedtime consistency SD > 45 min, give concrete
   routine fixes (consistent 90-min-cycle bedtime, earlier PM finish, no
   caffeine after the cutoff, cool/dark/screen-free wind-down).
SESSION FIELDS: every day object must include day_intensity (hard|easy|rest) that matches its sessions (hard = quality run or heavy strength). day_intensity=rest only when that day has no sessions at all; a day with mobility or stretching is easy, not rest. Every PM (evening) session must include finish_by exactly equal to the pm_finish_by value. Sessions may include caffeine_allowed (true only where the policy allows) and fueling_cue only for runs >= 60 min or race day.
HARD CONSTRAINTS: in a race week schedule target_runs_in_week runs in total (race day counts as 1 of them, distance = event.distance_km) and 1-2 easy shakeout runs whose combined distance is <= non_race_max_km; set caffeine_allowed to false unless the policy blocked_reason is null and the session is an AM hard/long run; the SUM of distance_km over every run must be <= max_weekly_km (keep each run at or below km_per_run_max); never put a run or calisthenics on a locked rest day; hit runs_per_week and calisthenics_per_week exactly; heavy strength only on a quality-run day, never on an easy run day; total km and every single run stay under the caps. RULES: never invent paces, kilometres, citations or medical advice. Use only
the guardrail envelope values supplied. Output strict json only, exactly this shape:
{"week_start":"2026-12-21","coach_summary":"...","guardrails_applied":["..."],"days":[{"date":"2026-12-21","sessions":[{"type":"run","title":"Easy aerobic run","intensity":"easy","duration_min":30,"distance_km":4,"pace_band":"7'14\"-8'36\"/km","details":"4 km easy","rationale":"Seiler 80/20","evidence_ref":"Seiler 2010"}]}]}
All 7 days must be present, each with a sessions array.`;

const DEFAULT_PREFS = {
  enabled: true,
  cron_day: 'Sun',
  cron_hour: 12,
  runs_per_week: 4,
  quality_days: ['Wed', 'Sun'],
  calisthenics_per_week: 3,
  calisthenics_split: 'skill_strength',
  mobility_mode: 'post_run',
  rest_days: [],
  available_minutes_weekday: 45,
  available_minutes_weekend: 90,
  am_pm_split: true,
  am_pm_order: 'auto',
  min_rest_days: 1,
  hard_days_hard: true,
  custom_rule: '',
  fueling_cues_enabled: true,
  caffeine_enabled: true,
  caffeine_cutoff_hour: 12,
  target_bedtime: '23:00',
  target_wake_time: '06:30',
};

const DAY_ORDER = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function fmtPace(lo, hi) {
  const f = (s) => `${Math.floor(s / 60)}'${String(Math.round(s % 60)).padStart(2, '0')}"`;
  return lo && hi ? `${f(lo)}-${f(hi)}/km` : null;
}

function prefsOf(device) {
  const rows = store.dedupeBy(store.readAll('planner_prefs', device), (r) => r.id || 'prefs');
  const saved = rows[rows.length - 1]?.prefs || {};
  return { ...DEFAULT_PREFS, ...saved };
}

function sanitizePrefs(patch) {
  // A string/array here used to spread into numeric keys and persist junk.
  const out =
    patch && typeof patch === 'object' && !Array.isArray(patch)
      ? { ...patch }
      : {};
  if ('min_rest_days' in out) out.min_rest_days = clampMinRest(out.min_rest_days);
  if ('am_pm_order' in out && !['auto', 'run_am_strength_pm', 'strength_am_run_pm'].includes(out.am_pm_order)) {
    out.am_pm_order = 'auto';
  }
  if ('am_pm_split' in out) out.am_pm_split = out.am_pm_split !== false;
  if ('hard_days_hard' in out) out.hard_days_hard = out.hard_days_hard !== false;
  if ('custom_rule' in out) out.custom_rule = String(out.custom_rule || '').slice(0, 160);
  if ('fueling_cues_enabled' in out) out.fueling_cues_enabled = out.fueling_cues_enabled !== false;
  if ('caffeine_enabled' in out) out.caffeine_enabled = out.caffeine_enabled !== false;
  if ('caffeine_cutoff_hour' in out) {
    const h = Number(out.caffeine_cutoff_hour);
    out.caffeine_cutoff_hour = Number.isFinite(h) ? Math.max(0, Math.min(23, Math.round(h))) : 12;
  }
  const hhmm = (v, fallback) =>
    /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(v || '')) ? String(v) : fallback;
  if ('target_bedtime' in out) out.target_bedtime = hhmm(out.target_bedtime, '23:00');
  if ('target_wake_time' in out) out.target_wake_time = hhmm(out.target_wake_time, '06:30');
  return out;
}

function savePrefs(device, patch) {
  const prefs = { ...prefsOf(device), ...sanitizePrefs(patch) };
  store.append('planner_prefs', device, [
    { id: 'prefs', prefs, updatedAt: Math.floor(Date.now() / 1000) },
  ]);
  return prefs;
}

/** A week counts as planned only while a draft or accepted plan owns it. */
function weekAlreadyPlanned(device, week) {
  const rows = store
    .readAll('ai_weekly_plans', device)
    .filter((p) => p.week_start === week);
  if (!rows.length) return false;
  // The newest row for that week is the plan of record; a dismissed dry-run
  // must not block the unattended cron from generating the real week.
  const latest = rows.reduce((a, b) =>
    (Number(b.created_at) || 0) >= (Number(a.created_at) || 0) ? b : a,
  );
  return latest.status !== 'dismissed';
}

function planRows(device) {
  return store.dedupeBy(store.readAll('ai_weekly_plans', device), (p) => p.week_start);
}

function latestPlan(device) {
  const rows = store.readAll('ai_weekly_plans', device);
  if (!rows.length) return null;
  const byWeek = new Map();
  for (const r of rows) byWeek.set(r.week_start, r); // last write wins
  const sorted = [...byWeek.values()].sort((a, b) => b.created_at - a.created_at);
  return sorted[0] || null;
}

function sessionsInRange(device, from, to) {
  return store
    .dedupeBy(store.readAll('planner_sessions', device), (s) => `${s.date}|${s.title}`)
    .filter((s) => s.date && s.date >= from && s.date <= to)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

function dayDate(weekStart, idx) {
  const t = Date.parse(weekStart + 'T00:00:00Z') + idx * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

const EASY_INTENSITIES = ['easy', 'recovery', 'long_easy'];
const SESSION_TYPES = ['run', 'calisthenics', 'mobility', 'stretch', 'rest'];
const SLOTS = ['morning', 'evening'];
const DAY_INTENSITIES = ['hard', 'easy', 'rest'];

function isQualityRun(s) {
  return s && s.type === 'run' && s.intensity && !EASY_INTENSITIES.includes(s.intensity);
}

function isHeavy(s) {
  return Boolean(s) && (s.type === 'calisthenics' || isQualityRun(s));
}

/** Day-level facts shared by the validator, the fallback and the UI. */
function dayFacts(day) {
  const sessions = ((day && day.sessions) || []).filter((s) => s && s.type !== 'rest');
  const runs = sessions.filter((s) => s.type === 'run');
  const quality = runs.filter(isQualityRun);
  const easyRuns = runs.filter((s) => !isQualityRun(s));
  const strength = sessions.filter((s) => s.type === 'calisthenics');
  const intensity = !sessions.length
    ? 'rest'
    : quality.length || strength.length
      ? 'hard'
      : 'easy';
  return { sessions, runs, quality, easyRuns, strength, intensity };
}

/** week-date-slot-type-idx, so a done tick survives a plan regeneration. */
function sessionId(weekStart, date, slot, type, idx) {
  return [weekStart, date, slot || 'any', type, idx].join('-');
}

function clampMinRest(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(1, Math.min(3, Math.round(n))) : 1;
}

/** Validate an LLM plan against the envelope. Returns errors + normalized plan. */
function validatePlan(plan, env, prefs, weekStart) {
  const errors = [];
  if (!plan || typeof plan !== 'object') return { ok: false, errors: ['plan is not an object'] };
  if (!Array.isArray(plan.days) || plan.days.length !== 7) {
    errors.push('days must contain exactly 7 entries');
  }
  const days = (plan.days || []).map((d, i) => ({
    date: d.date || dayDate(weekStart, i),
    sessions: Array.isArray(d.sessions) ? d.sessions : [],
    day_intensity: d.day_intensity,
  }));

  const split = prefs.am_pm_split !== false && env.am_pm_split !== false;
  const minRest = clampMinRest(env.min_rest_days != null ? env.min_rest_days : prefs.min_rest_days);
  const facts = [];
  const usedIds = new Map();
  let totalKm = 0;
  let runs = 0;
  let calisthenics = 0;
  let fullRest = 0;

  for (const d of days) {
    const dow = new Date(d.date + 'T00:00:00Z').getUTCDay();
    const dayName = DAY_ORDER[dow === 0 ? 6 : dow - 1];
    const f = dayFacts(d);
    facts.push(f);
    if (!f.sessions.length) fullRest++;
    if (d.day_intensity != null && !DAY_INTENSITIES.includes(d.day_intensity)) {
      errors.push(`${d.date}: day_intensity must be hard|easy|rest`);
    } else if (d.day_intensity != null && d.day_intensity !== f.intensity) {
      errors.push(`${d.date}: day_intensity ${d.day_intensity} but the day is ${f.intensity}`);
    }
    const isRaceDate = env.race && env.race.date === d.date;
    if (!isRaceDate && (prefs.rest_days || []).includes(dayName)) {
      for (const s of f.sessions) {
        if (s.type === 'run' || s.type === 'calisthenics') {
          errors.push(`${d.date} is a locked rest day but has ${s.type}`);
        }
      }
    }
    for (const s of f.sessions) {
      if (!SESSION_TYPES.includes(s.type)) {
        errors.push(`${d.date}: unknown session type ${s.type}`);
      }
      if (s.session_id) {
        if (usedIds.has(s.session_id)) {
          errors.push(`${d.date}: duplicate session_id ${s.session_id}`);
        }
        usedIds.set(s.session_id, d.date);
      }
      if (s.type === 'run') {
        runs++;
        const km = Number(s.distance_km) || 0;
        const isRace = s.intensity === 'race';
        // A race is the athlete's fixed commitment: its distance is not
        // training volume and cannot be trimmed by the caps.
        if (!isRace) totalKm += km;
        if (!isRace && km > env.max_single_run_km + 0.01) {
          errors.push(`${d.date}: run ${km} km exceeds single-run cap ${env.max_single_run_km}`);
        }
        if (!isRace && env.intensity_gate === 'easy_only' && isQualityRun(s)) {
          errors.push(`${d.date}: quality run not allowed while intensity gate is easy_only`);
        }
      }
      if (s.type === 'calisthenics') calisthenics++;
      const recoveryType = ['mobility', 'stretch'].includes(s.type);
      if (!recoveryType && (split ? !SLOTS.includes(s.slot) : s.slot != null && !SLOTS.includes(s.slot))) {
        errors.push(`${d.date}: ${s.type} needs slot morning|evening`);
      }
      // finish_by and caffeine_allowed are derived constraints, not model
      // choices: fill them rather than rejecting an otherwise valid week.
      if (!recoveryType && s.slot === 'evening' && env.pm_finish_by) {
        s.finish_by = env.pm_finish_by;
      }
      if (s.type !== 'rest') {
        s.caffeine_allowed = C.sessionCaffeineAllowed(s.slot, s.intensity, {
          policy: env.ergogenic_policy,
          valley: Boolean(env.wave && env.wave.is_valley_week),
        });
      }
    }
    // Double day: two sessions cannot share a slot, and two heavy sessions in
    // the same slot would just be one very hard morning.
    if (f.sessions.length > 1) {
      const bySlot = new Map();
      for (const s of f.sessions) {
        if (['mobility', 'stretch'].includes(s.type)) continue;
        const slot = s.slot || 'any';
        if (bySlot.has(slot)) {
          errors.push(`${d.date}: two sessions in the ${slot} slot`);
        } else {
          bySlot.set(slot, s);
        }
      }
      if (bySlot.size < f.sessions.length) {
        const heavies = [...bySlot.values()].filter(isHeavy);
        if (heavies.length > 1 && !split) {
          errors.push(`${d.date}: two heavy sessions in one slot`);
        }
      }
    }
    // Hard days hard, easy days truly easy: heavy strength never rides an
    // easy run day.
    if (f.easyRuns.length && f.strength.length) {
      const runSlots = f.runs.map((x) => x.slot).filter(Boolean);
      const collides = f.strength.some(
        (x) => !x.slot || runSlots.includes(x.slot),
      );
      if (!env.am_pm_split || collides) {
        errors.push(`${d.date}: easy run day carries heavy strength in the run slot`);
      }
    }
  }

  if (fullRest < minRest) {
    errors.push(`needs ${minRest} full rest day(s), has ${fullRest}`);
  }
  // Lower-body strength is dropped in taper/race/recovery weeks; the only
  // strength block this planner has is heavy, so none may appear.
  if (env.lower_body_strength === 'drop' && calisthenics > 0) {
    errors.push('heavy lower-body strength is not allowed in this block phase');
  }
  // Race week: race day exact, training around it capped and strength-free.
  if (env.race && env.block_phase === 'race_week') {
    const raceDate = env.race.date;
    const raceDay = days.find((d) => d.date === raceDate);
    const raceSession = raceDay?.sessions.find((x) => x.intensity === 'race');
    if (!raceSession) {
      errors.push(`${raceDate}: race day must carry intensity "race"`);
    } else if (
      env.race.distance_km &&
      Math.abs(Number(raceSession.distance_km) - Number(env.race.distance_km)) > 0.05
    ) {
      errors.push(
        `${raceDate}: race distance ${raceSession.distance_km} km must equal the event ${env.race.distance_km} km`,
      );
    }
    if (env.non_race_km_cap != null) {
      const trainKm = days.reduce(
        (n, d) =>
          n +
          (d.sessions || [])
            .filter((x) => x.type === 'run' && x.intensity !== 'race')
            .reduce((m, x) => m + (Number(x.distance_km) || 0), 0),
        0,
      );
      if (trainKm > env.non_race_km_cap + 0.01) {
        errors.push(
          `race week training km ${trainKm.toFixed(1)} exceeds ${env.non_race_km_cap} km cap`,
        );
      }
    }
    const idx = days.findIndex((d) => d.date === raceDate);
    if (idx > 0) {
      const before = days[idx - 1];
      if (before.sessions.some((x) => x.type === 'calisthenics')) {
        errors.push(`${before.date}: no strength the day before a race`);
      }
    }
  }
  if (totalKm > env.max_weekly_km + 0.01) {
    errors.push(`weekly run volume ${totalKm.toFixed(1)} km exceeds cap ${env.max_weekly_km}`);
  }
  if (runs !== env.runs_per_week) {
    errors.push(`expected ${env.runs_per_week} run days, got ${runs}`);
  }
  if (calisthenics !== env.calisthenics_per_week) {
    errors.push(`expected exactly ${env.calisthenics_per_week} calisthenics days, got ${calisthenics}`);
  }
  const runDistances = facts.flatMap((f) => f.runs.map((r) => Number(r.distance_km) || 0));
  if (
    runDistances.length >= 3 &&
    env.block_phase !== 'race_week' &&
    env.block_phase !== 'recovery'
  ) {
    const sorted = [...runDistances].sort((a, b) => a - b);
    const longest = sorted[sorted.length - 1];
    const others = sorted.slice(0, -1);
    const median = others[Math.floor(others.length / 2)] || 0;
    if (median > 0 && longest < median * 1.25) {
      errors.push(
        `long run ${longest} km must be >= 1.25x the median easy run ${median} km`,
      );
    }
  }
  const custom = G.parseCustomRule(prefs.custom_rule);
  if (custom.longRunDay) {
    const targetIdx = days.findIndex((d) => {
      const dow = new Date(d.date + 'T00:00:00Z').getUTCDay();
      return DAY_ORDER[dow === 0 ? 6 : dow - 1] === custom.longRunDay;
    });
    if (targetIdx >= 0) {
      const longestOnDay = Math.max(
        0,
        ...facts[targetIdx].runs.map((r) => Number(r.distance_km) || 0),
      );
      const globalLongest = runDistances.length ? Math.max(...runDistances) : 0;
      if (longestOnDay < globalLongest - 0.05) {
        errors.push(`custom rule: longest run must be on ${custom.longRunDay}`);
      }
    }
  }
  if (custom.qualityDay && env.intensity_gate !== 'easy_only') {
    const targetIdx = days.findIndex((d) => {
      const dow = new Date(d.date + 'T00:00:00Z').getUTCDay();
      return DAY_ORDER[dow === 0 ? 6 : dow - 1] === custom.qualityDay;
    });
    if (targetIdx >= 0 && facts[targetIdx].quality.length === 0) {
      errors.push(`custom rule: quality session must be on ${custom.qualityDay}`);
    }
  }
  if (prefs.mobility_mode === 'daily') {
    days.forEach((d, i) => {
      if (facts[i].intensity === 'rest') return;
      const hasMobility = d.sessions.some((x) =>
        ['mobility', 'stretch'].includes(x.type),
      );
      if (!hasMobility) errors.push(`${d.date}: daily mobility missing`);
    });
  }

  // Sunday -> Monday wrap is part of the week: a hard Sunday makes next Monday
  // hard too, so treat the seven days as a ring.
  // A malformed plan can carry fewer than 7 days; validate what exists instead
  // of throwing on facts[i] === undefined.
  for (let i = 0; i < facts.length - (facts.length === 7 ? 0 : 1); i++) {
    const a = facts[i];
    const b = facts[(i + 1) % facts.length];
    if (a.quality.length && b.quality.length) {
      errors.push(
        `${days[i].date} and ${days[(i + 1) % 7].date}: back-to-back hard run days`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    totalKm: Math.round(totalKm * 10) / 10,
    days: days.map((d, i) => ({
      date: d.date,
      day_intensity: facts[i].intensity,
      sessions: d.sessions.map((s, idx) => ({
        ...s,
        session_id: s.session_id || sessionId(weekStart, d.date, s.slot, s.type, idx),
      })),
    })),
  };
}
/** Deterministic plan used when there is no key or the model broke the rules. */
function deterministicPlan(ctx, env, prefs, weekStart) {
  const lockedRest = prefs.rest_days || [];
  const minRest = clampMinRest(env.min_rest_days != null ? env.min_rest_days : prefs.min_rest_days);
  const restTarget = Math.max(
    lockedRest.length,
    minRest,
    Number(env.rest_target) || 0,
  );
  const split = prefs.am_pm_split !== false;
  const order = ['run_am_strength_pm', 'strength_am_run_pm'].includes(prefs.am_pm_order)
    ? prefs.am_pm_order
    : 'auto';
  const quality = env.intensity_gate === 'easy_only'
    ? []
    : (env.quality_days || []).filter((q) => !lockedRest.includes(q));

  // Rest days: the locked ones, then the extras at the end of the week so the
  // long run is always followed by a full rest day.
  const unlocked = DAY_ORDER.map((d, i) => ({ d, i })).filter((x) => !lockedRest.includes(x.d));
  const extraRest = Math.max(0, Math.min(restTarget - lockedRest.length, unlocked.length - 3));
  const restIdx = new Set(unlocked.slice(unlocked.length - extraRest).map((x) => x.i));
  const active = unlocked.filter((x) => !restIdx.has(x.i));
  const runsWant = Math.min(Math.max(1, Number(env.runs_per_week) || 1), active.length);
  // A race on this week's calendar owns its day and the one before it.
  const race = env.race || null;
  const raceI = race ? Number(race.index) : -1;

  // Run days: quality days first, then spread the rest evenly.
  const runIdx = new Set();
  for (const q of quality) {
    const c = active.find((x) => x.d === q);
    if (c && runIdx.size < runsWant) runIdx.add(c.i);
  }
  const free = active.filter((x) => !runIdx.has(x.i));
  while (runIdx.size < runsWant && free.length) {
    // Greedy farthest-point: keep run days apart instead of clustering them.
    let best = 0;
    let bestGap = -1;
    for (let k = 0; k < free.length; k++) {
      const i = free[k].i;
      let dist = 7;
      for (const j of runIdx) {
        const d = Math.min(Math.abs(i - j), 7 - Math.abs(i - j));
        if (d < dist) dist = d;
      }
      if (dist > bestGap) {
        bestGap = dist;
        best = k;
      }
    }
    runIdx.add(free.splice(best, 1)[0].i);
  }
  // The long run closes the active block; the next day is rest by construction.
  const lastActive = active[active.length - 1];
  if (lastActive && !runIdx.has(lastActive.i)) {
    const drop = [...runIdx].sort((a, b) => a - b).pop();
    if (drop != null) runIdx.delete(drop);
    runIdx.add(lastActive.i);
  }
  if (raceI >= 0) {
    runIdx.add(raceI);
    while (runIdx.size > Math.max(1, runsWant)) {
      const drop = [...runIdx].filter((i) => i !== raceI).sort((a, b) => a - b)[0];
      if (drop == null) break;
      runIdx.delete(drop);
    }
  }
  let longI = lastActive ? lastActive.i : 6;
  const customRule = G.parseCustomRule(prefs.custom_rule);
  if (customRule.longRunDay) {
    const idx = DAY_ORDER.indexOf(customRule.longRunDay);
    if (idx >= 0 && active.some((x) => x.i === idx) && idx !== raceI) {
      longI = idx;
      runIdx.add(idx);
      while (runIdx.size > Math.max(1, runsWant)) {
        const drop = [...runIdx]
          .filter((i) => i !== idx && i !== raceI)
          .sort((a, b) => a - b)[0];
        if (drop == null) break;
        runIdx.delete(drop);
      }
    }
  }

  if (longI === raceI) {
    const before = [...runIdx].filter((i) => i !== raceI).sort((a, b) => a - b).pop();
    longI = before != null ? before : -1;
  }
  // Two quality runs side by side (Sunday wraps onto Monday) are not a plan:
  // keep the earlier one, the other stays an easy run.
  const qualityDays = [...runIdx]
    .filter((i) => quality.includes(DAY_ORDER[i]))
    .sort((a, b) => a - b);
  const keptQuality = new Set();
  for (const i of qualityDays) {
    const tooClose = [...keptQuality].some((k) => (k + 1) % 7 === i || (i + 1) % 7 === k);
    if (!tooClose) keptQuality.add(i);
  }
  if (raceI >= 0) {
    // Race day is the one hard run; its neighbours stay easy.
    keptQuality.delete(raceI);
    keptQuality.delete((raceI + 6) % 7);
    keptQuality.delete((raceI + 1) % 7);
  }
  const isQualityDay = (i) => keptQuality.has(i);

  // Calisthenics: standalone days first, then hard run days (hard days hard).
  // The long run is easy, so it can never host the heavy block.
  const blockedByRace = new Set(
    raceI >= 0 ? [raceI, raceI - 1].filter((i) => i >= 0) : [],
  );
  const splitDay = prefs.am_pm_split !== false;
  const calRunHosts = [...runIdx]
    .filter((i) => i !== longI && !blockedByRace.has(i))
    .filter((i) => splitDay || isQualityDay(i));
  const standalone = active.filter(
    (x) => !runIdx.has(x.i) && !blockedByRace.has(x.i),
  );
  const calWant = Math.min(
    Math.max(0, Number(env.calisthenics_per_week) || 0),
    standalone.length + calRunHosts.length,
  );
  const calIdx = new Set();
  const addCal = (i) => {
    if (calIdx.size >= calWant) return;
    if ([...calIdx].some((c) => (c + 1) % 7 === i || (i + 1) % 7 === c)) return;
    calIdx.add(i);
  };
  for (const x of standalone) addCal(x.i);
  for (const i of calRunHosts) addCal(i);
  // Exact strength count wins over the spacing preference: fill the remainder
  // even if that makes two strength days adjacent.
  for (const x of standalone) {
    if (calIdx.size >= calWant) break;
    calIdx.add(x.i);
  }
  for (const i of calRunHosts) {
    if (calIdx.size >= calWant) break;
    calIdx.add(i);
  }

  // Long-run prominence is a hard rule: solve for the shortest long run that is
  // >= 1.25x every easy run inside the same weekly cap.
  const runCount = Math.max(1, runIdx.size);
  const cap = Number(env.max_weekly_km) || 0;
  const longTarget =
    cap > 0 && runCount > 1 ? (1.25 * cap) / (runCount + 0.25) : cap;
  const longKm = Math.max(
    2,
    Math.min(
      Number(env.max_single_run_km) || longTarget,
      Math.ceil(longTarget * 10) / 10,
    ),
  );
  const perRun = Math.max(
    1.5,
    Math.floor(((cap - longKm) / Math.max(1, runCount - 1)) * 10) / 10,
  );


  const days = DAY_ORDER.map((label, i) => {
    const date = dayDate(weekStart, i);
    const sessions = [];
    const isRace = i === raceI;
    const isRun = runIdx.has(i) && !isRace;
    const isCal = calIdx.has(i);
    const isDouble = isRun && isCal;
    const isQuality = isRun && isQualityDay(i) && i !== longI;
    const isLong = isRun && i === longI;
    const runSlot = split ? (isDouble && order === 'strength_am_run_pm' ? 'evening' : 'morning') : null;
    const calSlot = split ? (isDouble && order === 'strength_am_run_pm' ? 'morning' : 'evening') : null;

    const sessionCaffeine = (slot, intensity) =>
      C.sessionCaffeineAllowed(slot, intensity, {
        policy: env.ergogenic_policy,
        valley: Boolean(env.wave && env.wave.is_valley_week),
      });
    const fuelingCueFor = (slot, intensity, minutes) =>
      C.fuelingCue(slot, intensity, minutes, {
        policy: env.ergogenic_policy,
        valley: Boolean(env.wave && env.wave.is_valley_week),
      });
    if (isRace) {
      sessions.push({
        type: 'run',
        title: race.name || 'Race day',
        intensity: 'race',
        duration_min:
          Number(race.target_min) ||
          (Number(race.target_time_s) ? Math.round(Number(race.target_time_s) / 60) : 0) ||
          Math.round((Number(race.distance_km) || 10) * 6),
        distance_km: Number(race.distance_km) || null,
        pace_band: (() => {
          const aim = Number(
            race.goal_pace_sec_per_km ||
              race.aimed_pace_s_km ||
              race.predicted_pace_s_km,
          );
          return aim ? fmtPace(aim, aim) : null;
        })(),
        details: 'Race day: run the goal you entered, no extra volume before or after',
        rationale: 'Race day is the one hard run; everything else supports it.',
        evidence_ref: 'Seiler 2010',
        ...(split ? { slot: 'morning' } : {}),
        caffeine_allowed: sessionCaffeine('morning', 'race'),
        ...(fuelingCueFor('morning', 'race', race.distance_km ? race.distance_km * 6 : 120)
          ? { fueling_cue: fuelingCueFor('morning', 'race', race.distance_km ? race.distance_km * 6 : 120) }
          : {}),
      });
    }

    if (isRun) {
      const remaining = Math.max(
        2,
        Math.floor((env.max_weekly_km - perRun * (runIdx.size - 1)) * 10) / 10,
      );
      const km = isLong
        ? Math.min(env.max_single_run_km, Math.max(remaining, longKm))
        : Math.min(env.max_single_run_km, perRun);
      sessions.push({
        type: 'run',
        title: isQuality ? 'Quality session' : isLong ? 'Long easy run' : 'Easy aerobic run',
        intensity: env.intensity_gate === 'easy_only'
          ? 'easy'
          : isLong
            ? 'long_easy'
            : isQuality
              ? 'threshold'
              : 'easy',
        duration_min: Math.round(km * 7),
        distance_km: km,
        pace_band: isQuality
          ? fmtPace(...env.paces_sec_per_km.threshold)
          : fmtPace(...env.paces_sec_per_km.easy),
        details: isQuality
          ? '2 km easy, 3 x 6 min threshold with 2 min float, 1 km easy'
          : `${km} km continuous, nasal-breathing effort`,
        rationale: isQuality
          ? 'Seiler: keep hard work to ~20% of the week and away from long-run day.'
          : 'Easy volume builds aerobic base without adding strain (Seiler 80/20).',
        evidence_ref: 'Seiler 2010',
        ...(runSlot ? { slot: runSlot } : {}),
        ...(runSlot === 'evening' ? { finish_by: env.pm_finish_by } : {}),
        caffeine_allowed: sessionCaffeine(runSlot, isLong ? 'long_easy' : isQuality ? 'threshold' : 'easy'),
        ...(fuelingCueFor(runSlot, isLong ? 'long_easy' : isQuality ? 'threshold' : 'easy', Math.round(km * 7))
          ? { fueling_cue: fuelingCueFor(runSlot, isLong ? 'long_easy' : isQuality ? 'threshold' : 'easy', Math.round(km * 7)) }
          : {}),
      });
    }
    if (isCal) {
      const calSplit = prefs.calisthenics_split || 'skill_strength';
      sessions.push({
        type: 'calisthenics',
        title:
          calSplit === 'skill_strength'
            ? 'Skill + strength (planche, handstand, BSS)'
            : calSplit === 'upper_lower'
              ? 'Upper / lower strength'
              : calSplit === 'ppl'
                ? 'Push / pull / legs'
                : 'Full body strength',
        intensity: 'strength',
        duration_min: isDouble ? 30 : 35,
        details:
          calSplit === 'skill_strength'
            ? 'Planche lean 4x20s · wall handstand 4x30s + 3 freestanding attempts · L-sit 4x10s · Bulgarian split squat 3x5/leg (tempo 3-1-1) · weighted pull-up 4x3-5'
            : '3-5 reps per set, 3-4 working sets, 2 min rest, leave 2 reps in reserve',
        rationale: isDouble
          ? 'Gabbett: stack strength after the hard run so easy days stay easy.'
          : 'Cook/Silbernagel: heavy-slow progressive loading beats high-rep burnouts.',
        evidence_ref: isDouble ? 'Gabbett 2016' : 'Cook & Silbernagel',
        ...(calSlot ? { slot: calSlot } : {}),
        ...(calSlot === 'evening' ? { finish_by: env.pm_finish_by } : {}),
      });
    }
    // Mobility never buys a rest day: a full rest day stays empty, daily
    // mobility or not. Rest is the rule the week is built on.
    const wantsMobility =
      (isRun || isCal || isRace) &&
      (prefs.mobility_mode === 'daily' || (prefs.mobility_mode === 'post_run' && isRun));
    if (wantsMobility) {
      // A third session would need a third slot; fold it into the first one.
      const mobilityText =
        'Ankle rocks 2x10/side · calf isometrics 3x30s · hip openers 2x8/side (Milewski 2014)';
      const taken = sessions.map((s) => s.slot).filter(Boolean);
      const openSlot =
        ['morning', 'evening'].find((sl) => !taken.includes(sl)) ?? 'evening';
      if (openSlot) {
        sessions.push({
          type: 'mobility',
          title: prefs.mobility_mode === 'daily' ? 'Daily 10 min mobility' : 'Post-run mobility',
          intensity: 'recovery',
          duration_min: 10,
          details: mobilityText,
          rationale: 'Milewski: keep mobility/bodywork when trimming load.',
          evidence_ref: 'Milewski 2014',
          ...(split ? { slot: openSlot } : {}),
          ...(openSlot === 'evening' ? { finish_by: env.pm_finish_by } : {}),
        });
      } else if (sessions.length) {
        sessions[0].details = `${sessions[0].details} · mobility: ${mobilityText}`;
      }
    }
    const facts = dayFacts({ sessions });
    const withIds = sessions.map((s, idx) => ({
      ...s,
      session_id: sessionId(weekStart, date, s.slot, s.type, idx),
    }));
    if (!withIds.length) {
      withIds.push({
        type: 'rest',
        title: 'Rest day',
        intensity: 'rest',
        duration_min: 0,
        details: lockedRest.includes(label) ? 'Locked rest day' : 'Full rest or easy walk',
        rationale: 'Recovery is where adaptation happens.',
        evidence_ref: 'Gabbett 2016',
        session_id: sessionId(weekStart, date, null, 'rest', 0),
      });
    }
    return {
      date,
      label,
      day_intensity: withIds.length && withIds[0].type === 'rest' ? 'rest' : facts.intensity,
      sessions: withIds,
    };
  });

  return {
    week_start: weekStart,
    coach_summary:
      `Deterministic plan: ${env.runs_per_week} runs, ${(env.max_weekly_km).toFixed(1)} km ceiling, ` +
      `${env.intensity_gate === 'easy_only' ? 'easy only (pain/sleep gate)' : 'spaced quality days'}, ` +
      `${env.calisthenics_per_week} skill-strength sessions, ${restTarget} full rest days.`,
    guardrails_applied: [
      `weekly cap ${env.max_weekly_km} km`,
      `single-run cap ${env.max_single_run_km} km`,
      env.intensity_gate === 'easy_only' ? 'easy only' : 'quality allowed',
      `min rest days ${minRest}`,
      env.pain_guard ? `${env.pain_guard.site} protection` : null,
      env.deload_reason ? `deload: ${env.deload_reason}` : null,
    ].filter(Boolean),
    days,
  };
}

function postJson(url, body, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname,
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        timeout: 45000,
      },
      (res) => {
        let raw = '';
        res.on('data', (d) => (raw += d));
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`deepseek HTTP ${res.statusCode}: ${raw.slice(0, 300)}`));
          }
          try {
            resolve(JSON.parse(raw));
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('deepseek timeout')));
    req.on('error', reject);
    req.write(JSON.stringify(body));
    req.end();
  });
}

async function callLLM(messages, key, model) {
  // thinking+json_object on V4.1-Flash can return empty content (answer lands in
  // reasoning_content) and reasoning tokens eat max_tokens. Keep it simple:
  // no thinking, generous budget, strict JSON contract in the prompt.
  const out = await postJson(
    'https://api.deepseek.com/chat/completions',
    {
      model: model || process.env.DEEPSEEK_MODEL || 'deepseek-flash',
      messages,
      thinking: { type: 'disabled' },
      response_format: { type: 'json_object' },
      temperature: 0.3,
      max_tokens: 8192,
    },
    { authorization: `Bearer ${key}` },
  );
  const choice = out.choices && out.choices[0] ? out.choices[0] : {};
  const msg = choice.message || {};
  const text = (msg.content || '').trim();
  const meta = {
    finish_reason: choice.finish_reason || null,
    usage: out.usage || null,
    content_len: text.length,
    reasoning_len: (msg.reasoning_content || '').length,
    content_preview: text.slice(0, 500),
  };
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (_) {
      meta.parse_error = true;
    }
  }
  return { data, meta };
}

/** Structured proof of what the plan did, and why any rule was relaxed. */
function ruleReport(plan, env, prefs) {
  const days = plan.days || [];
  const runs = days.flatMap((d) => d.sessions.filter((x) => x.type === 'run'));
  const cal = days.flatMap((d) => d.sessions.filter((x) => x.type === 'calisthenics'));
  const rest = days.filter((d) => d.day_intensity === 'rest').length;
  const mobilityDays = days.filter((d) =>
    d.sessions.some((x) => ['mobility', 'stretch'].includes(x.type)),
  ).length;
  const trainingDays = days.filter((d) => d.day_intensity !== 'rest').length;
  const pm = days.flatMap((d) => d.sessions.filter((x) => x.slot === 'evening'));
  const distances = runs.map((r) => Number(r.distance_km) || 0).sort((a, b) => a - b);
  const longest = distances.length ? distances[distances.length - 1] : 0;
  const median = distances.length > 1
    ? distances[Math.floor((distances.length - 1) / 2)]
    : 0;
  const requestedRuns = Number(prefs.runs_per_week) || env.runs_per_week;
  const requestedCal = Number(prefs.calisthenics_per_week) || 0;
  const capReason =
    env.block_phase === 'race_week' || env.block_phase === 'recovery' || env.block_phase === 'prep_taper'
      ? env.block_phase
      : 'active-day budget';
  const checks = [
    runs.length === requestedRuns
      ? `runs: ${runs.length}/${requestedRuns} ✓`
      : `runs: ${runs.length}/${requestedRuns} (capped: ${capReason})`,
    cal.length === requestedCal
      ? `strength: ${cal.length}/${requestedCal} ✓`
      : `strength: ${cal.length}/${requestedCal} (capped: ${capReason})`,
    `mobility: ${mobilityDays}/${prefs.mobility_mode === 'daily' ? trainingDays : runs.length}`,
    `rest: ${rest}/${env.min_rest_days}`,
    `am_pm: ${pm.length ? 'ok' : 'n/a'}`,
    `long_run: ${longest} vs ${median} km`,
  ];
  const overrides = [];
  if (env.intensity_gate === 'easy_only') {
    const pain = env.pain_guard;
    overrides.push(
      pain
        ? `Quality paused: ${pain.site} soreness ${pain.soreness}/5 in the last 14 days`
        : 'Quality paused: sleep debt gate is active',
    );
  }
  if (env.calisthenics_per_week < Number(prefs.calisthenics_per_week || 0)) {
    overrides.push(
      `Strength capped ${env.calisthenics_per_week}/${prefs.calisthenics_per_week}: only ${env.active_days} active days with ${env.runs_per_week} runs`,
    );
  }
  if (Number(prefs.runs_per_week) > env.runs_per_week) {
    overrides.push(
      `Runs capped ${env.runs_per_week}/${prefs.runs_per_week}: rest floor and active-day budget`,
    );
  }
  const qualitySelected = (prefs.quality_days || []).length;
  if (prefs.hard_days_hard !== false && qualitySelected > env.quality_days.length) {
    overrides.push(
      `${qualitySelected} quality days clamped to ${env.quality_days.length}: hard-days-hard allows no adjacent hard days`,
    );
  }
  if (env.wave && env.wave.is_valley_week) {
    overrides.push(`Valley week (${env.wave.wave_pattern} wk ${env.wave.wave_week}): volume and intensity reduced`);
  }
  if (env.block_phase === 'race_week') {
    overrides.push('Race week: strength dropped, training km capped around the race');
  }
  if (env.block_phase === 'recovery') {
    overrides.push('Recovery week after a >=10 km race: easy_only');
  }
  return { rule_checks: checks, active_overrides: overrides };
}

function buildMessages(ctx, env, prefs, violations) {
  const user = {
    task: 'Write next week training plan as strict JSON.',
    schema: {
      week_start: 'ISO Monday',
      coach_summary: '2-3 sentences',
      guardrails_applied: ['string'],
      days: [
        {
          date: 'ISO',
          sessions: [
            {
              type: 'run|calisthenics|mobility|stretch|rest',
              title: 'string',
              intensity: 'easy|long_easy|threshold|interval|strength|recovery|rest|race',
              duration_min: 0,
              distance_km: 0,
              pace_band: 'string',
              details: 'string',
              rationale: 'string',
              evidence_ref: 'string',
            },
          ],
        },
      ],
    },
    athlete_14d: {
      vdot: ctx.vdot,
      ctl: ctx.ctl,
      atl: ctx.atl,
      tsb: ctx.tsb,
      resting_hr: ctx.rhr,
      sleep_avg_min: ctx.sleep14_min,
      last_week_km: ctx.lastWeekKm,
      two_week_avg_km: ctx.twoWeekAvgKm,
      pain: ctx.recentPain,
      next_event: ctx.nextEvent,
      days_to_race: ctx.daysToRace,
      events: ctx.events || [],
      last_week: ctx.lastWeek || null,
      block_phase: ctx.block_phase || 'base',
      target_event: ctx.target_event || null,
      future_events: ctx.future_events || [],
      previous_month: ctx.previous_month || null,
      current_week: ctx.current_week || null,
      aimed_race_pace: ctx.aimed_race_pace || null,
      lower_body_strength: env.lower_body_strength || 'progression',
      wave: ctx.wave || null,
      running_iq: ctx.running_iq || null,
      sleep_quality: ctx.current_week?.sleep_quality || null,
      ergogenic_policy: env.ergogenic_policy || null,
      pm_finish_by: env.pm_finish_by || null,
      target_bedtime: env.target_bedtime || null,
      target_wake_time: env.target_wake_time || null,
    },
    custom_rule: String(prefs.custom_rule || '').slice(0, 160) || null,
    session_shape:
      'every day has day_intensity hard|easy|rest; every session has session_id, and slot morning|evening when the day has two sessions',
    guardrails: env,
    week_start: ctx.weekStart,
    hard_constraints: {
      locked_rest_days: prefs.rest_days || [],
      min_full_rest_days: env.min_rest_days,
      max_weekly_km: env.max_weekly_km,
      max_single_run_km: env.max_single_run_km,
      km_per_run_max: Math.floor((Number(env.max_weekly_km) / Math.max(1, Number(env.runs_per_week) || 1)) * 10) / 10,
      runs_per_week: env.runs_per_week,
      calisthenics_per_week: env.calisthenics_per_week,
      intensity_gate: env.intensity_gate,
      block_phase: env.block_phase,
      lower_body_strength: env.lower_body_strength,
      pm_finish_by: env.pm_finish_by,
      race_day: env.race ? { date: env.race.date, distance_km: env.race.distance_km } : null,
      target_runs_in_week: env.runs_per_week,
      race_week_rule: env.race
        ? 'Exactly ' + env.runs_per_week + ' run sessions this week: the race on ' +
          env.race.date + ' (distance ' + env.race.distance_km + ' km) plus easy shakeouts on other days. No other runs.'
        : null,
      non_race_max_km: env.non_race_km_cap,
      non_race_km_cap: env.non_race_km_cap,
      valley_week: Boolean(env.wave && env.wave.is_valley_week),
    },
    must_use_dates: DAY_ORDER.map((d, i) => dayDate(ctx.weekStart, i)),
    retry_violations: violations || null,
  };
  const lockedLabels = prefs.rest_days || [];
  const minRestTarget = Math.max(1, Number(env.min_rest_days) || 1);
  const unlockedLabels = G.DAYS.filter((d) => !lockedLabels.includes(d));
  const extraRest = Math.max(
    0,
    Math.min(
      Math.max(lockedLabels.length, minRestTarget) - lockedLabels.length,
      unlockedLabels.length - 3,
    ),
  );
  const restLabels = new Set([
    ...lockedLabels,
    ...unlockedLabels.slice(unlockedLabels.length - extraRest),
  ]);
  if (env.race && env.block_phase === 'race_week' && ctx.weekStart) {
    const raceIdx = G.DAYS.findIndex((_, i) => dayDate(ctx.weekStart, i) === env.race.date);
    if (raceIdx > 0) restLabels.add(G.DAYS[raceIdx - 1]);
    restLabels.add(G.DAYS[0]);
  }
  const restDates = G.DAYS
    .map((label, i) => ({ label, i }))
    .filter((x) => restLabels.has(x.label))
    .map((x) => dayDate(ctx.weekStart, x.i));
  const skeletonPlan = deterministicPlan(ctx, env, prefs, ctx.weekStart);
  const skeleton = skeletonPlan.days.map((d) => ({
    date: d.date,
    day_intensity: d.day_intensity,
    sessions: d.sessions.map((x) => ({
      type: x.type,
      slot: x.slot || null,
      intensity: x.intensity || null,
      distance_km: x.distance_km ?? null,
    })),
  }));
  const hardRules = [
    'SKELETON (copy these days, session types, slots and counts exactly; you may rewrite titles/details): ' +
      JSON.stringify(skeleton),
    `COUNTS: exactly ${env.runs_per_week} runs, ${env.calisthenics_per_week} strength and at least ${env.min_rest_days} full rest day(s); double days only with the AM/PM split.`,
    `RUNS: exactly ${env.runs_per_week} run days (no more, no fewer).`,
    `STRENGTH: exactly ${env.calisthenics_per_week} calisthenics days.`,
    `MOBILITY: ${prefs.mobility_mode === 'daily' ? 'a mobility session on EVERY training day (not on rest days)' : 'a mobility session on every run day'}; mobility needs no slot or finish_by.`,
    `FULL REST (sessions: [] exactly, ZERO sessions — no run, no strength, no mobility): ${restDates.join(', ') || 'at least ' + minRestTarget + ' day(s)'}.`,
    `COUNTS: exactly ${env.runs_per_week} runs and ${env.calisthenics_per_week} strength over ${env.active_days} active days; strength pairs on a run day ONLY in the opposite AM/PM slot.`,
    env.race ? 'RACE DAY: the race day also needs its mobility session, and exactly the target number of runs in total.' : null,
    'STRENGTH PLACEMENT: never on an easy or long run day; only on a standalone day or a quality-run day.',
    `REST: at least ${env.min_rest_days} full rest day(s); locked: ${(prefs.rest_days || []).join(', ') || 'none'}.`,
    `SLOTS: ${env.am_pm_split ? 'AM/PM split on (' + env.am_pm_order + ')' : 'single session per day'}.`,
    `HARD DAYS: ${env.hard_days_hard ? 'stack strength on hard run days; no adjacent quality runs' : 'keep hard days apart'}.`,
    (() => {
      const rc = Math.max(1, Number(env.runs_per_week) || 1);
      const cap = Number(env.max_weekly_km) || 0;
      if (cap <= 0 || rc < 3) return "LONG RUN: the longest run must be >= 1.25x the median easy run.";
      const lt = Math.min(Number(env.max_single_run_km) || 99, Math.ceil((1.25 * cap) / (rc + 0.25) * 10) / 10);
      const easy = Math.floor(((cap - lt) / Math.max(1, rc - 1)) * 10) / 10;
      return "LONG RUN: make the longest run " + lt + " km and the other runs about " + easy + " km (long >= 1.25x easy).";
    })(),
    env.race ? `RACE WEEK: race on ${env.race.date}, ${env.race.distance_km} km; training km <= ${env.non_race_km_cap}.` : null,
    prefs.custom_rule ? `ATHLETE RULE: ${prefs.custom_rule}` : null,
  ].filter(Boolean).join(' ');
  return [
    { role: 'system', content: hardRules + ' ' + KB },

    { role: 'user', content: JSON.stringify(user) },
  ];
}

async function generate(device, opts = {}) {
  if (opts.weekStart && !G.isValidIsoDate(opts.weekStart)) {
    throw new Error('week_start must be YYYY-MM-DD');
  }
  const prefs = prefsOf(device);
  const ctx = await G.buildContext(device, { weekStart: opts.weekStart });
  const env = G.computeEnvelope(ctx, prefs);
  const weekStart = ctx.weekStart;

  const existing = planRows(device).find((p) => p.week_start === weekStart);
  if (existing && existing.status === 'draft' && !opts.force) {
    return { plan: existing, cached: true };
  }

  const key = process.env.DEEPSEEK_API_KEY || '';
  let plan = null;
  let source = 'deterministic';
  let errors = [];
  let violations = null;

  if (key) {
    for (let attempt = 0; attempt < 2 && !plan; attempt++) {
      try {
        const { data: candidate, meta } = await callLLM(
          buildMessages(ctx, env, prefs, violations),
          key,
        );
        // Persist the metadata so a failed call can be diagnosed without pm2 logs.
        try {
          const dir = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'meta');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(
            path.join(dir, 'last-planner-debug.json'),
            JSON.stringify(
              {
                at: new Date().toISOString(),
                attempt,
                ...meta,
                top_level_keys: Object.keys(candidate || {}),
                days_is_array: Array.isArray(candidate && candidate.days),
              },
              null,
              2,
            ),
          );
        } catch (_) {}
        if (!meta.content_len) {
          errors = ['empty model content'];
          violations = errors;
          if (meta.finish_reason === 'length') errors.push('finish_reason=length');
          continue;
        }
        if (meta.finish_reason === 'length') {
          errors = ['model output cut by max_tokens (finish_reason=length)'];
          violations = errors;
          continue;
        }
        // Models sometimes wrap the plan or key days by date; normalise both
        // before validation instead of failing the whole week.
        if (candidate && candidate.plan && !candidate.days) {
          Object.assign(candidate, candidate.plan);
        }
        if (candidate && candidate.days && !Array.isArray(candidate.days)) {
          candidate.days = Object.values(candidate.days);
        }
        const check = validatePlan(candidate, env, prefs, weekStart);
        if (check.ok) {
          plan = { ...candidate, days: check.days };
          source = 'deepseek';
        } else {
          errors = check.errors;
          violations = check.errors;
        }
        // Append every attempt (ok or not) so failures can be diagnosed without
        // guessing which rule the model broke.
        try {
          const dir = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'meta');
          fs.mkdirSync(dir, { recursive: true });
          fs.appendFileSync(
            path.join(dir, 'last-planner-attempts.jsonl'),
            JSON.stringify({
              at: new Date().toISOString(),
              week: weekStart,
              attempt: attempt + 1,
              finish_reason: meta.finish_reason,
              content_len: meta.content_len,
              ok: check.ok,
              errors: check.errors,
              days: (candidate && Array.isArray(candidate.days) ? candidate.days : []).map((d, i) => ({
                date: d.date || dayDate(weekStart, i),
                day_intensity: d.day_intensity,
                sessions: (d.sessions || []).map((x) => ({
                  type: x.type,
                  slot: x.slot || null,
                  intensity: x.intensity || null,
                  km: x.distance_km ?? null,
                  finish_by: x.finish_by ?? null,
                })),
              })),
            }) + String.fromCharCode(10),
          );
        } catch (_) {}
      } catch (e) {
        errors = [e.message];
      }
    }
  }

  if (!plan) {
    plan = deterministicPlan(ctx, env, prefs, weekStart);
    // The fallback is held to the same rules as the model. If it ever fails
    // them, the violations are recorded instead of being served silently.
    const fallbackCheck = validatePlan(plan, env, prefs, weekStart);
    const reasons = [...(errors || [])];
    if (fallbackCheck.ok) {
      plan = { ...plan, days: fallbackCheck.days };
    } else {
      reasons.push(...fallbackCheck.errors);
      console.error('planner: deterministic fallback broke the envelope', fallbackCheck.errors);
    }
    if (reasons.length) plan.clamp_reasons = reasons;
  }

  const report = ruleReport(plan, env, prefs);
  plan.rule_checks = report.rule_checks;
  plan.active_overrides = report.active_overrides;
  plan.block_phase = ctx.block_phase || 'base';

  plan.wave = ctx.wave || null;
  plan.running_iq = ctx.running_iq || null;
  plan.ergogenic_policy = env.ergogenic_policy || null;
  plan.target_event = ctx.target_event || null;
  plan.aimed_race_pace = ctx.aimed_race_pace || null;
  plan.lower_body_strength = env.lower_body_strength || 'progression';

  const record = {
    week_start: weekStart,
    status: 'draft',
    source,
    created_at: Math.floor(Date.now() / 1000),
    plan,
    envelope: env,
    rule_checks: report.rule_checks,
    active_overrides: report.active_overrides,
    periodization: {

      block_phase: ctx.block_phase || 'base',
      target_event: ctx.target_event || null,
      aimed_race_pace: ctx.aimed_race_pace || null,
      previous_month: ctx.previous_month || null,
      current_week: ctx.current_week || null,
      future_events: ctx.future_events || [],
      lower_body_strength: env.lower_body_strength || 'progression',
      wave: ctx.wave || null,
      running_iq: ctx.running_iq || null,
      sleep_quality: ctx.current_week?.sleep_quality || null,
      ergogenic_policy: env.ergogenic_policy || null,
    },
    context: {
      vdot: ctx.vdot,
      tsb: ctx.tsb,
      ctl: ctx.ctl,
      atl: ctx.atl,
      sleep14_min: ctx.sleep14_min,
      twoWeekAvgKm: ctx.twoWeekAvgKm,
      recentPain: ctx.recentPain,
      daysToRace: ctx.daysToRace,
    },
  };
  store.append('ai_weekly_plans', device, [record]);
  if (ctx.wave) {
    store.append('planner_wave', device, [
      { week_start: weekStart, ...ctx.wave, created_at: Math.floor(Date.now() / 1000) },
    ]);
  }
  return { plan: record, cached: false };
}

function sessionDoneRows(device) {
  return store.dedupeBy(
    store.readAll('planner_session_done', device),
    (r) => r.session_id || r.date + '|' + r.title,
  );
}

function setSessionDone(device, { date, title, session_id, done }) {
  if (!session_id && (!date || !title)) {
    return { ok: false, error: 'session_id or date+title required' };
  }
  const row = { date, title, done: done !== false, updatedAt: Math.floor(Date.now() / 1000) };
  if (session_id) row.session_id = session_id;
  store.append('planner_session_done', device, [row]);
  return { ok: true };
}

function accept(device) {
  const latest = latestPlan(device);
  if (!latest || latest.status !== 'draft') return { ok: false, error: 'no draft plan' };
  const rows = [];
  for (const d of latest.plan.days || []) {
    for (const s of d.sessions || []) {
      if (s.type === 'rest') continue;
      rows.push({
        date: d.date,
        week_start: latest.week_start,
        type: s.type,
        title: s.title,
        details: s.details || '',
        duration_min: Number(s.duration_min) || 0,
        distance_km: Number(s.distance_km) || null,
        pace_band: s.pace_band || null,
        intensity: s.intensity || null,
        evidence_ref: s.evidence_ref || null,
      });
    }
  }
  store.append('planner_sessions', device, rows);
  store.append('ai_weekly_plans', device, [
    { ...latest, status: 'accepted', accepted_at: Math.floor(Date.now() / 1000) },
  ]);
  return { ok: true, sessions: rows.length };
}

function dismiss(device) {
  const latest = latestPlan(device);
  if (!latest) return { ok: false, error: 'no plan' };
  store.append('ai_weekly_plans', device, [
    { ...latest, status: 'dismissed', dismissed_at: Math.floor(Date.now() / 1000) },
  ]);
  return { ok: true };
}

/** Sunday 12:00 Asia/Kuala_Lumpur, idempotent per week_start. */
const PLANNER_STATE = {
  last_tick_at: null,
  last_week: null,
  last_source: null,
  last_error: null,
};

function nextSundayIso() {
  // Sunday 12:00 MYT == Sunday 04:00 UTC. Computing it in local fields and
  // then subtracting the offset keeps the ISO honest.
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const add = (7 - now.getUTCDay()) % 7 || 7;
  const local = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + add,
    12,
  );
  return new Date(local - 8 * 3600 * 1000).toISOString();
}

function health() {
  return {
    enabled: true,
    has_api_key: Boolean(process.env.DEEPSEEK_API_KEY),
    next_tick_at: nextSundayIso(),
    ...PLANNER_STATE,
  };
}

function cronTick(devices) {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  if (now.getUTCDay() !== 0 || now.getUTCHours() !== 12) return [];
  const out = [];
  for (const device of devices) {
    const prefs = prefsOf(device);
    if (!prefs.enabled) continue;
    const week = G.nextMonday(new Date());
    if (weekAlreadyPlanned(device, week)) continue;
    generate(device, { weekStart: week }).then(
      () => out.push({ device, week, ok: true }),
      (e) => out.push({ device, week, ok: false, error: e.message }),
    );
  }
  return out;
}

module.exports = {
  KB,
  DEFAULT_PREFS,
  prefsOf,
  savePrefs,
  latestPlan,
  weekAlreadyPlanned,
  sessionsInRange,
  validatePlan,
  deterministicPlan,
  generate,
  accept,
  dismiss,
  cronTick,
  health,
  buildMessages,
  sessionDoneRows,
  setSessionDone,
};
