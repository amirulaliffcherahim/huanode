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
RULES: never invent paces, kilometres, citations or medical advice. Use only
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

function savePrefs(device, patch) {
  const prefs = { ...prefsOf(device), ...(patch || {}) };
  store.append('planner_prefs', device, [
    { id: 'prefs', prefs, updatedAt: Math.floor(Date.now() / 1000) },
  ]);
  return prefs;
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
  }));

  let totalKm = 0;
  let runs = 0;
  let calisthenics = 0;
  for (const d of days) {
    const dayName = DAY_ORDER[new Date(d.date + 'T00:00:00Z').getUTCDay() === 0 ? 6 : new Date(d.date + 'T00:00:00Z').getUTCDay() - 1];
    if ((prefs.rest_days || []).includes(dayName)) {
      for (const s of d.sessions) {
        if (s.type === 'run' || s.type === 'calisthenics') {
          errors.push(`${d.date} is a locked rest day but has ${s.type}`);
        }
      }
    }
    for (const s of d.sessions) {
      if (!['run', 'calisthenics', 'mobility', 'stretch', 'rest'].includes(s.type)) {
        errors.push(`${d.date}: unknown session type ${s.type}`);
      }
      if (s.type === 'run') {
        runs++;
        const km = Number(s.distance_km) || 0;
        totalKm += km;
        if (km > env.max_single_run_km + 0.01) {
          errors.push(`${d.date}: run ${km} km exceeds single-run cap ${env.max_single_run_km}`);
        }
        const quality = s.intensity && !['easy', 'recovery', 'long_easy'].includes(s.intensity);
        if (env.intensity_gate === 'easy_only' && quality) {
          errors.push(`${d.date}: quality run not allowed while intensity gate is easy_only`);
        }
      }
      if (s.type === 'calisthenics') calisthenics++;
    }
  }
  if (totalKm > env.max_weekly_km + 0.01) {
    errors.push(`weekly run volume ${totalKm.toFixed(1)} km exceeds cap ${env.max_weekly_km}`);
  }
  if (runs !== env.runs_per_week) {
    errors.push(`expected ${env.runs_per_week} run days, got ${runs}`);
  }
  if (calisthenics < env.calisthenics_per_week) {
    errors.push(`expected ${env.calisthenics_per_week} calisthenics days, got ${calisthenics}`);
  }
  return {
    ok: errors.length === 0,
    errors,
    totalKm: Math.round(totalKm * 10) / 10,
    days,
  };
}

/** Deterministic plan used when there is no key or the model broke the rules. */
function deterministicPlan(ctx, env, prefs, weekStart) {
  const runs = [];
  const quality = env.intensity_gate === 'easy_only' ? [] : env.quality_days;
  const rest = prefs.rest_days || [];
  const candidates = DAY_ORDER.map((d, i) => ({ d, i })).filter((x) => !rest.includes(x.d));
  // Spread run days: prefer quality days, then evenly across the week.
  // Interleave run and strength days instead of clumping all runs first:
  // R C R C R C R patterns keep hard/easy alternation (Gabbett).
  const runNeed = Math.min(env.runs_per_week, candidates.length);
  const calNeed = Math.min(env.calisthenics_per_week, Math.max(0, candidates.length - runNeed));
  const slots = candidates.map((c) => ({ ...c, role: null }));
  const pattern = [];
  let runsPlaced = 0;
  let calsPlaced = 0;
  for (let k = 0; k < slots.length && (runsPlaced < runNeed || calsPlaced < calNeed); k++) {
    const wantRun =
      runsPlaced < runNeed &&
      (calsPlaced >= calNeed || runsPlaced <= calsPlaced);
    if (wantRun) {
      slots[k].role = 'run';
      runsPlaced++;
    } else if (calsPlaced < calNeed) {
      slots[k].role = 'calisthenics';
      calsPlaced++;
    }
  }
  // Quality days must be run days: promote or swap when the pattern disagrees.
  for (const q of quality) {
    const idx = slots.findIndex((s) => s.d === q);
    if (idx < 0 || slots[idx].role === 'run') continue;
    const swap = slots.findIndex((s) => s.role === 'run');
    if (swap >= 0) {
      slots[swap].role = 'calisthenics';
      slots[idx].role = 'run';
    }
  }
  const chosen = slots.filter((s) => s.role === 'run');
  const longIdx = chosen[chosen.length - 1]?.i ?? 6;
  // Floor, never round up: 4 runs at 6.75 must not report 27.2 vs a 27 cap.
  const perRun = Math.max(
    2,
    Math.floor((env.max_weekly_km / Math.max(1, chosen.length)) * 10) / 10,
  );

  const calisthenicsDays = slots.filter((s) => s.role === 'calisthenics');

  const days = DAY_ORDER.map((label, i) => {
    const date = dayDate(weekStart, i);
    const sessions = [];
    const isRun = chosen.some((c) => c.i === i);
    if (isRun) {
      const isQuality = quality.includes(label);
      const isLong = i === longIdx && !isQuality;
      // Long run takes what is left of the weekly cap after the other runs,
      // never a fixed 45 % that could push the total over the envelope.
      const remaining = Math.max(
        2,
        Math.floor((env.max_weekly_km - perRun * (chosen.length - 1)) * 10) / 10,
      );
      const km = isLong
        ? Math.min(env.max_single_run_km, remaining)
        : Math.min(env.max_single_run_km, perRun);
      sessions.push({
        type: 'run',
        title: isQuality ? 'Quality session' : isLong ? 'Long easy run' : 'Easy aerobic run',
        intensity: env.intensity_gate === 'easy_only' ? 'easy' : isLong ? 'long_easy' : isQuality ? 'threshold' : 'easy',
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
        evidence_ref: isQuality ? 'Seiler 2010' : 'Seiler 2010',
      });
    }
    const isCal = calisthenicsDays.some((c) => c.i === i);
    if (isCal) {
      const split = prefs.calisthenics_split || 'skill_strength';
      sessions.push({
        type: 'calisthenics',
        title:
          split === 'skill_strength'
            ? 'Skill + strength (planche, handstand, BSS)'
            : split === 'upper_lower'
              ? 'Upper / lower strength'
              : split === 'ppl'
                ? 'Push / pull / legs'
                : 'Full body strength',
        intensity: 'strength',
        duration_min: 35,
        details:
          split === 'skill_strength'
            ? 'Planche lean 4x20s · wall handstand 4x30s + 3 freestanding attempts · L-sit 4x10s · Bulgarian split squat 3x5/leg (tempo 3-1-1) · weighted pull-up 4x3-5'
            : '3-5 reps per set, 3-4 working sets, 2 min rest, leave 2 reps in reserve',
        rationale: 'Cook/Silbernagel: heavy-slow progressive loading beats high-rep burnouts.',
        evidence_ref: 'Cook & Silbernagel',
      });
    }
    if (prefs.mobility_mode === 'daily' || (prefs.mobility_mode === 'post_run' && isRun)) {
      sessions.push({
        type: 'mobility',
        title: prefs.mobility_mode === 'daily' ? 'Daily 10 min mobility' : 'Post-run mobility',
        intensity: 'recovery',
        duration_min: 10,
        details: 'Ankle rocks 2x10/side · calf isometrics 3x30s · hip openers 2x8/side',
        rationale: 'Milewski: keep mobility/bodywork when trimming load; tendon isometrics help.',
        evidence_ref: 'Milewski 2014',
      });
    }
    if (!sessions.length) {
      sessions.push({
        type: 'rest',
        title: 'Rest day',
        intensity: 'rest',
        duration_min: 0,
        details: rest.includes(label) ? 'Locked rest day' : 'Full rest or easy walk',
        rationale: 'Recovery is where adaptation happens.',
        evidence_ref: 'Gabbett 2016',
      });
    }
    return { date, label, sessions };
  });

  // Too many runs and too few non-run days (5-6 runs, locked rest day): attach
  // a short strength block to run days so the requested count is still met.
  const caliShort = Math.max(
    0,
    env.calisthenics_per_week -
      days.reduce(
        (n, d) => n + d.sessions.filter((s) => s.type === 'calisthenics').length,
        0,
      ),
  );
  let added = 0;
  for (const d of days) {
    if (added >= caliShort) break;
    if (!d.sessions.some((s) => s.type === 'run')) continue;
    if (d.sessions.some((s) => s.type === 'calisthenics')) continue;
    d.sessions.push({
      type: 'calisthenics',
      title: 'Short strength after run',
      intensity: 'strength',
      duration_min: 20,
      details:
        '2-3 sets: planche lean 3x15s · Bulgarian split squat 2x5/leg · pull-ups 2x4',
      rationale: 'Gabbett: stack strength after the run so easy days stay easy.',
      evidence_ref: 'Gabbett 2016',
    });
    added++;
  }

  return {
    week_start: weekStart,
    coach_summary:
      `Deterministic plan: ${env.runs_per_week} runs, ${(env.max_weekly_km).toFixed(1)} km ceiling, ` +
      `${env.intensity_gate === 'easy_only' ? 'easy only (pain/sleep gate)' : 'two quality days'}, ` +
      `${env.calisthenics_per_week} skill-strength sessions.`,
    guardrails_applied: [
      `weekly cap ${env.max_weekly_km} km`,
      `single-run cap ${env.max_single_run_km} km`,
      env.intensity_gate === 'easy_only' ? 'easy only' : 'quality allowed',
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
              intensity: 'easy|long_easy|threshold|interval|strength|recovery|rest',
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
    },
    preferences: prefs,
    guardrails: env,
    week_start: ctx.weekStart,
    must_use_dates: DAY_ORDER.map((d, i) => dayDate(ctx.weekStart, i)),
    retry_violations: violations || null,
  };
  return [
    { role: 'system', content: KB },
    { role: 'user', content: JSON.stringify(user) },
  ];
}

async function generate(device, opts = {}) {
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
      } catch (e) {
        errors = [e.message];
      }
    }
  }

  if (!plan) {
    plan = deterministicPlan(ctx, env, prefs, weekStart);
    if (errors.length) plan.clamp_reasons = errors;
  }

  const record = {
    week_start: weekStart,
    status: 'draft',
    source,
    created_at: Math.floor(Date.now() / 1000),
    plan,
    envelope: env,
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
    if (planRows(device).some((p) => p.week_start === week)) continue;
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
