/**
 * HuaBand MCP server (SDK): the same server-computed truth the app reads,
 * exposed as MCP tools. Mounted stateless on /mcp (Streamable HTTP) by
 * hua-node.js and over stdio by mcp-stdio.js.
 *
 * Guarantees:
 *  - metrics are quoted from hua-node, never recomputed by the model;
 *  - destructive/multi-day writes are staged and need commit_proposal;
 *  - GPS routes are opt-in via get_run_route.
 */
'use strict';

const crypto = require('crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');

const store = require('./health-store');
const analytics = require('./analytics');
const endurance = require('./endurance-store');
const aiPlanner = require('./ai-planner');
const queue = require('./sync-queue');
const science = require('./science');
const percentiles = require('./percentiles');
const G = require('./planner-guardrails');
const { buildCalendar } = require('./calendar-payload');

const TOOL_NAMES = [
  'get_coaching_rules',
  'get_morning_checkin',
  'list_runs',
  'get_run_analysis',
  'get_run_route',
  'get_fitness_summary',
  'get_wellness_trends',
  'get_calendar',
  'log_checkin_or_pain',
  'mark_session_done',
  'propose_weekly_plan',
  'propose_calendar_edit',
  'propose_coaching_rules_update',
  'commit_proposal',
];

const INSTRUCTIONS = [
  'hua-node owns the maths. Quote the metrics it returns (CTL, ATL, TSB, VDOT, TRIMP, EF, decoupling_pct, safe_max_km, block_phase, aimed_pace_s_km) verbatim; never recompute them from raw samples.',
  'Call get_coaching_rules before advising, reviewing a week, or proposing a training plan.',
  'Never call commit_proposal until you have shown the user the exact diff and guardrail result from a propose_* tool and they explicitly confirmed.',
  'Only call get_run_route when the user asks for a map, coordinates, or a GPS segment breakdown.',
].join('\n');

const PROPOSAL_TTL_MS = 10 * 60 * 1000;
const proposals = new Map();

function stage(device, action, payload, diff) {
  const token = crypto.randomBytes(16).toString('hex');
  proposals.set(token, {
    device,
    action,
    payload,
    diff,
    expiresAt: Date.now() + PROPOSAL_TTL_MS,
  });
  return {
    confirmation_token: token,
    expires_in_s: PROPOSAL_TTL_MS / 1000,
    diff,
    note: 'Nothing written yet. Show the diff; call commit_proposal only after explicit confirmation.',
  };
}

function takeProposal(token) {
  const p = proposals.get(token);
  if (!p) return { error: 'unknown or already used confirmation_token' };
  proposals.delete(token);
  if (Date.now() > p.expiresAt) return { error: 'confirmation_token expired' };
  return { proposal: p };
}

function deviceOf(raw) {
  return store.resolveDevice('workouts', raw || 'default');
}

function isoToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function textResult(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] };
}

async function contextAndEnvelope(device, weekStart) {
  const prefs = aiPlanner.prefsOf(device);
  const ctx = await G.buildContext(device, { weekStart });
  const env = G.computeEnvelope(ctx, prefs);
  return { prefs, ctx, env };
}

function downsample(points, maxPoints) {
  if (!Array.isArray(points) || points.length <= maxPoints) return points;
  const step = points.length / maxPoints;
  const out = [];
  for (let i = 0; i < maxPoints; i++) out.push(points[Math.floor(i * step)]);
  return out;
}

function runRow(entry) {
  return {
    canonical_id: entry.canonical_id,
    date: entry.local_date || null,
    title: entry.summary?.title || entry.sport_raw || 'Run',
    sport: entry.sport_family || null,
    distance_m: entry.summary?.distance_m ?? null,
    moving_s: entry.summary?.moving_s ?? null,
    avg_pace_s_km: entry.summary?.avg_pace_sec_per_km ?? null,
    avg_hr_bpm: entry.summary?.avg_hr_bpm ?? null,
    max_hr_bpm: entry.summary?.max_hr_bpm ?? null,
    elevation_gain_m: entry.summary?.elev_gain_m ?? null,
    source: entry.sources?.strava ? 'strava' : 'band',
  };
}

async function getCoachingRules({ device }) {
  const dev = deviceOf(device);
  const { prefs, env, ctx } = await contextAndEnvelope(dev);
  return textResult({
    device: dev,
    prefs,
    block_phase: env.block_phase,
    target_event: ctx.target_event,
    aimed_race_pace: ctx.aimed_race_pace,
    lower_body_strength: env.lower_body_strength,
    pm_finish_by: env.pm_finish_by,
    target_bedtime: env.target_bedtime,
    target_wake_time: env.target_wake_time,
    wave: env.wave,
    running_iq: env.running_iq || ctx.running_iq || null,
    ergogenic_policy: env.ergogenic_policy,
    sleep_quality: env.sleep_quality,
    envelope: env,
  });
}

async function getMorningCheckin({ device }) {
  const dev = deviceOf(device);
  const today = isoToday();
  const { env } = await contextAndEnvelope(dev);
  const a = analytics.handleAnalytics(new URLSearchParams({ device: dev, days: '7' }));
  const pmc = await endurance.getPmcResponse(7, dev);
  const latest = pmc.latest_day || {};
  const cal = await buildCalendar(dev, today, today);
  return textResult({
    device: dev,
    date: today,
    sleep: {
      breakdown: a.sleepBreakdown,
      minutes_7d: a.baselines?.sleepMinutes7d ?? null,
      efficiency_pct: a.baselines?.sleepEfficiency ?? null,
      nights: (a.sleepNights || []).slice(-3),
    },
    resting_hr: {
      nocturnal_bpm: latest.recovery?.nocturnal_rhr_bpm ?? null,
      rhr_7d: a.baselines?.rhr7d ?? null,
      rhr_28d: a.baselines?.rhr28d ?? null,
    },
    spo2: { avg_7d: a.baselines?.spo2Avg7d ?? null, min_7d: a.baselines?.spo2Min7d ?? null },
    load: {
      ctl: latest.pmc?.run_ctl ?? null,
      atl: latest.pmc?.run_atl ?? null,
      tsb: latest.pmc?.run_tsb ?? null,
      safe_max_km_today: latest.recovery?.safe_max_km_today ?? null,
    },
    readiness: {
      score: a.readiness?.score ?? null,
      label: a.readiness?.label ?? null,
      components: a.readiness?.components || [],
    },
    physiology: {
      vdot: a.physiology?.vdot ?? null,
      vo2max_est: a.physiology?.vo2Max ?? null,
      form: a.physiology?.formLabel ?? null,
    },
    pain: cal.pain,
    events: cal.events,
    next_event: cal.next_event,
    wave: env.wave,
    running_iq: env.running_iq || null,
    ergogenic_policy: env.ergogenic_policy,
    sleep_quality: env.sleep_quality,
    sessions_today: cal.sessions.filter((s) => s.date === today),
    sessions_done_today: cal.session_done.filter((s) => s.date === today),
  });
}

async function listRuns({ device, from, to, limit }) {
  const dev = deviceOf(device);
  const idx = await endurance.buildWorkoutIndex(dev);
  const cap = Math.min(Math.max(Number(limit) || 50, 1), 300);
  const runs = Object.values(idx.workouts)
    .filter((w) => w.sport_family === 'run')
    .filter((w) => (!from || w.local_date >= from) && (!to || w.local_date <= to))
    .sort((x, y) => (x.start_utc < y.start_utc ? 1 : -1))
    .slice(0, cap)
    .map(runRow);
  return textResult({
    device: dev,
    count: runs.length,
    runs,
    note: 'Summary fields only; GPS stays on the server.',
  });
}

async function getRunAnalysis({ device, canonical_id }) {
  const dev = deviceOf(device);
  const out = await endurance.analyzeRun(canonical_id, { device: dev });
  if (!out) return textResult({ error: `run not found: ${canonical_id}` });
  return textResult(out);
}

async function findBandNumber(dev, canonicalId) {
  const idx = await endurance.buildWorkoutIndex(dev);
  const entry = idx.workouts[canonicalId];
  if (!entry) return null;
  const startS = Math.floor(Date.parse(entry.start_utc) / 1000);
  const rows = store.readAllProjected('workouts', dev, ['track']);
  let best = null;
  for (const r of rows) {
    if (!Number(r.number)) continue;
    if (Math.abs(Number(r.startTime) - startS) <= 120) {
      if (!best || Number(r.track_len) > Number(best.track_len)) best = r;
    }
  }
  return best ? Number(best.number) : null;
}

async function getRunRoute({ device, canonical_id, max_points }) {
  const dev = deviceOf(device);
  const number = await findBandNumber(dev, canonical_id);
  if (number == null) return textResult({ error: 'no band GPS track for that run' });
  const row = store.readWorkoutByNumber(dev, number);
  if (!row || !Array.isArray(row.track) || row.track.length < 2) {
    return textResult({ error: 'no GPS points stored for that run' });
  }
  const maxPoints = Math.min(Math.max(Number(max_points) || 400, 50), 2000);
  const track = row.track;
  const points = downsample(track, maxPoints).map((p) => ({
    t: p.ts ?? p.t ?? null,
    lat: p.lat ?? null,
    lon: p.lon ?? null,
    ele: p.ele ?? p.alt ?? null,
    hr: p.hr ?? p.heartRate ?? null,
    pace_s_km: p.pace ?? null,
  }));
  return textResult({
    device: dev,
    canonical_id,
    workout_number: number,
    points,
    stored_points: track.length,
    downsampled_to: points.length,
  });
}

async function getFitnessSummary({ device }) {
  const dev = deviceOf(device);
  const pmc = await endurance.getPmcResponse(30, dev);
  const latest = pmc.latest_day || {};
  const a = analytics.handleAnalytics(new URLSearchParams({ device: dev, days: '30' }));
  const vdot = latest.fitness?.vdot_current || endurance.getProfile().vdot?.current_vdot || 30.8;
  const paces = science.vdotTrainingPaces(vdot);
  const report = percentiles.buildReport({
    profile: endurance.getProfile(),
    physiology: { ...a.physiology, vo2Max: vdot, vo2MaxSource: 'vdot' },
    predictions: {
      pace5kSec: latest.fitness?.predictions_s?.['5k'] || a.predictions?.pace5kSec,
      t10kSec: latest.fitness?.predictions_s?.['10k'] || a.predictions?.t10kSec,
      tHalfSec: latest.fitness?.predictions_s?.['hm'] || a.predictions?.tHalfSec,
    },
  });
  const zz = a.physiology?.zoneMinutes || {};
  const total = (zz.z1 || 0) + (zz.z2 || 0) + (zz.z3 || 0) + (zz.z4 || 0) + (zz.z5 || 0);
  const pct = (n) => (total ? Math.round((n / total) * 100) : null);
  return textResult({
    device: dev,
    pmc: {
      ctl: latest.pmc?.run_ctl ?? null,
      atl: latest.pmc?.run_atl ?? null,
      tsb: latest.pmc?.run_tsb ?? null,
    },
    vdot,
    predictions: latest.fitness?.predictions_s || a.predictions,
    training_paces: paces,
    seiler_30d: {
      easy_pct: pct((zz.z1 || 0) + (zz.z2 || 0)),
      mod_pct: pct(zz.z3 || 0),
      hard_pct: pct((zz.z4 || 0) + (zz.z5 || 0)),
    },
    percentiles: report,
    running_iq: require('./running-iq').coachingContext(dev),
    wave: (() => {
      const rows = store.readAll('planner_wave', dev).sort((a, b) => (a.week_start < b.week_start ? -1 : 1));
      return rows.length ? rows[rows.length - 1] : null;
    })(),
  });
}

async function getWellnessTrends({ device, days }) {
  const dev = deviceOf(device);
  const n = Math.min(Math.max(Number(days) || 14, 7), 90);
  const a = analytics.handleAnalytics(new URLSearchParams({ device: dev, days: String(n) }));
  const cal = await buildCalendar(dev, '', '');
  return textResult({
    device: dev,
    days: n,
    daily: a.daily,
    sleep_nights: a.sleepNights,
    baselines: a.baselines,
    readiness: a.readiness,
    pain: cal.pain,
    insights: a.insights,
  });
}

async function getCalendarTool({ device, from, to }) {
  return textResult(await buildCalendar(deviceOf(device), from || '', to || ''));
}

function isIsoDate(v) {
  const value = String(v || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const t = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value;
}

async function logCheckinOrPain({ device, date, body_part, severity, note, ran }) {
  const dev = deviceOf(device);
  const day = date || isoToday();
  if (!isIsoDate(day)) {
    return textResult({ ok: false, error: 'date must be YYYY-MM-DD' });
  }
  const wrote = [];
  if (body_part || severity != null) {
    const row = {
      id: crypto.randomUUID(),
      date: day,
      site: body_part || null,
      severity: severity != null ? Math.max(1, Math.min(5, Math.round(Number(severity)))) : null,
      note: note ? String(note).slice(0, 300) : null,
      updatedAt: Math.floor(Date.now() / 1000),
    };
    store.append('pain_logs', dev, [row]);
    wrote.push(row);
  }
  if (note || ran != null) {
    const mark = {
      date: day,
      ran: ran === true ? true : ran === false ? false : null,
      note: note ? String(note).slice(0, 500) : null,
      updatedAt: Math.floor(Date.now() / 1000),
    };
    store.append('calendar_marks', dev, [mark]);
    wrote.push(mark);
  }
  percentiles.invalidateReportCache(dev);
  return textResult({ device: dev, date: day, written: wrote, ok: wrote.length > 0 });
}

async function markSessionDone({ device, session_id, done, date, title }) {
  const dev = deviceOf(device);
  const out = aiPlanner.setSessionDone(dev, {
    session_id: session_id || undefined,
    date,
    title,
    done: done !== false,
  });
  return textResult({ device: dev, ...out });
}

async function proposeWeeklyPlan({ device, week_start, days }) {
  const dev = deviceOf(device);
  const { prefs, ctx, env } = await contextAndEnvelope(dev, week_start);
  const plan = { week_start: week_start || ctx.weekStart, days: days || [] };
  const check = aiPlanner.validatePlan(plan, env, prefs, plan.week_start);
  if (!check.ok) {
    return textResult({
      ok: false,
      violations: check.errors,
      block_phase: env.block_phase,
      guardrails: env,
      note: 'No token issued: fix the violations and propose again.',
    });
  }
  const diff = {
    week_start: plan.week_start,
    block_phase: env.block_phase,
    sessions: check.days.reduce(
      (n, d) => n + d.sessions.filter((s) => s.type !== 'rest').length,
      0,
    ),
    total_km: check.totalKm,
    full_rest_days: check.days.filter((d) => d.day_intensity === 'rest').length,
    days: check.days.map((d) => ({
      date: d.date,
      day_intensity: d.day_intensity,
      sessions: d.sessions.map((s) => `${s.type}${s.slot ? ':' + s.slot : ''} ${s.title}`),
    })),
  };
  return textResult(
    stage(
      dev,
      'weekly_plan',
      {
        plan: { ...plan, days: check.days },
        env,
        ctx_summary: {
          block_phase: ctx.block_phase,
          target_event: ctx.target_event,
          aimed_race_pace: ctx.aimed_race_pace,
        },
      },
      diff,
    ),
  );
}

async function proposeCalendarEdit({ device, ops }) {
  const dev = deviceOf(device);
  const list = Array.isArray(ops) ? ops : [];
  if (!list.length) return textResult({ ok: false, error: 'ops required' });
  const cal = await buildCalendar(dev, '', '');
  const before = {
    events: cal.events.map((e) => ({
      id: e.id,
      name: e.name,
      date: e.date,
      distance_km: e.distance_km,
      priority: e.priority,
      target_time_s: e.target_time_s,
    })),
    sessions: cal.sessions.length,
  };
  const after = { events: before.events.slice(), sessions: before.sessions };
  for (const op of list) {
    if (
      (op.kind === 'event_add' || op.kind === 'event_update') &&
      !isIsoDate(op.date)
    ) {
      return textResult({ ok: false, error: 'event date must be YYYY-MM-DD' });
    }
    if (op.kind === 'event_add' || op.kind === 'event_update') {
      const ev = {
        id: op.id,
        name: op.name || 'Race Event',
        date: op.date,
        distance_km: op.distance_km,
        target_time_s: op.target_time_s,
        priority: op.priority,
      };
      const i = after.events.findIndex((e) => e.id === ev.id);
      if (i >= 0) after.events[i] = { ...after.events[i], ...ev };
      else after.events.push(ev);
    } else if (op.kind === 'event_delete') {
      after.events = after.events.filter((e) => e.id !== op.id);
    } else if (op.kind === 'session_add') {
      after.sessions += (op.sessions || []).length;
    } else if (op.kind === 'session_move' || op.kind === 'session_delete') {
      after.sessions = Math.max(0, after.sessions - 1);
    } else {
      return textResult({ ok: false, error: `unknown op kind ${op.kind}` });
    }
  }
  return textResult(stage(dev, 'calendar_edit', { ops: list }, { before, after }));
}

async function proposeCoachingRulesUpdate({ device, prefs }) {
  const dev = deviceOf(device);
  const before = aiPlanner.prefsOf(dev);
  const after = { ...before, ...(prefs || {}) };
  return textResult(stage(dev, 'coaching_rules', { prefs: prefs || {} }, { before, after }));
}

async function commitProposal({ confirmation_token }) {
  const got = takeProposal(confirmation_token);
  if (got.error) return textResult({ ok: false, error: got.error });
  const { proposal } = got;
  const dev = proposal.device;
  if (proposal.action === 'weekly_plan') {
    const { plan, env, ctx_summary } = proposal.payload;
    const record = {
      week_start: plan.week_start,
      status: 'draft',
      source: 'mcp',
      created_at: Math.floor(Date.now() / 1000),
      plan: {
        ...plan,
        block_phase: ctx_summary.block_phase,
        target_event: ctx_summary.target_event,
        aimed_race_pace: ctx_summary.aimed_race_pace,
      },
      envelope: env,
    };
    store.append('ai_weekly_plans', dev, [record]);
    return textResult({ ok: true, committed: 'weekly_plan', week_start: record.week_start });
  }
  if (proposal.action === 'coaching_rules') {
    const saved = aiPlanner.savePrefs(dev, proposal.payload.prefs);
    return textResult({ ok: true, committed: 'coaching_rules', prefs: saved });
  }
  if (proposal.action === 'calendar_edit') {
    const results = [];
    for (const op of proposal.payload.ops) {
      if (op.kind === 'event_add' || op.kind === 'event_update') {
        try {
          results.push(queue.handleEventPost({ ...op, device: dev }));
        } catch (err) {
          results.push({ error: err.message });
        }
      } else if (op.kind === 'event_delete') {
        results.push(queue.handleEventPost({ id: op.id, device: dev, deleted: true }));
      } else if (op.kind === 'session_add') {
        const rows = (op.sessions || []).map((s) => ({
          ...s,
          week_start: s.week_start || op.week_start || null,
        }));
        store.append('planner_sessions', dev, rows);
        results.push({ inserted: rows.length });
      } else if (op.kind === 'session_move' || op.kind === 'session_delete') {
        store.append('planner_sessions', dev, [
          { ...op, deleted: true, updatedAt: Math.floor(Date.now() / 1000) },
        ]);
        results.push({ tombstoned: true });
      }
    }
    percentiles.invalidateReportCache(dev);
    return textResult({ ok: true, committed: 'calendar_edit', results });
  }
  return textResult({ ok: false, error: 'unknown staged action' });
}

function buildServer() {
  const server = new McpServer(
    { name: 'hua-node', version: '1.0.0' },
    { instructions: INSTRUCTIONS },
  );
  const deviceArg = z
    .string()
    .optional()
    .describe('Band device id; defaults to the only bucket');
  const register = (name, config, cb) => server.registerTool(name, config, cb);

  register('get_coaching_rules', {
    title: 'Coaching rules + active guardrails',
    description:
      'Planner prefs, 3-horizon envelope, block phase, aimed race pace. Call before advising.',
    inputSchema: { device: deviceArg },
  }, getCoachingRules);

  register('get_morning_checkin', {
    title: 'Morning check-in',
    description:
      'One composite call: sleep, RHR, SpO2, CTL/ATL/TSB, readiness, pain, next race, today sessions.',
    inputSchema: { device: deviceArg },
  }, getMorningCheckin);

  register('list_runs', {
    title: 'List runs',
    description: 'Band + Strava runs in a date range, summary fields only (no GPS).',
    inputSchema: {
      device: deviceArg,
      from: z.string().optional(),
      to: z.string().optional(),
      limit: z.number().optional(),
    },
  }, listRuns);

  register('get_run_analysis', {
    title: 'Run deep-dive',
    description:
      'Server-computed GAP, TRIMP, EF, decoupling, splits, zones, gait for one run.',
    inputSchema: { device: deviceArg, canonical_id: z.string() },
  }, getRunAnalysis);

  register('get_run_route', {
    title: 'Run GPS route (opt-in)',
    description:
      'Downsampled GPS + elevation + HR + pace. Only call when the user asks for a map/coordinates.',
    inputSchema: {
      device: deviceArg,
      canonical_id: z.string(),
      max_points: z.number().optional(),
    },
  }, getRunRoute);

  register('get_fitness_summary', {
    title: 'Fitness summary',
    description: 'PMC, VDOT, race predictions, training paces, 30d Seiler split, percentiles.',
    inputSchema: { device: deviceArg },
  }, getFitnessSummary);

  register('get_wellness_trends', {
    title: 'Wellness trends',
    description: 'Daily rollups for sleep, RHR, steps, SpO2 and pain over N days.',
    inputSchema: { device: deviceArg, days: z.number().optional() },
  }, getWellnessTrends);

  register('get_calendar', {
    title: 'Calendar',
    description:
      'Runs, planned AM/PM sessions, done states, pain, notes, race events and next_event.',
    inputSchema: { device: deviceArg, from: z.string().optional(), to: z.string().optional() },
  }, getCalendarTool);

  register('log_checkin_or_pain', {
    title: 'Log check-in / pain',
    description: 'Immediate lightweight write: soreness log, day note, or manual ran toggle.',
    inputSchema: {
      device: deviceArg,
      date: z.string().optional(),
      body_part: z.string().optional(),
      severity: z.number().optional(),
      note: z.string().optional(),
      ran: z.boolean().optional(),
    },
  }, logCheckinOrPain);

  register('mark_session_done', {
    title: 'Mark session done',
    description: 'Mark an accepted planner session done/undone by stable session_id.',
    inputSchema: {
      device: deviceArg,
      session_id: z.string(),
      done: z.boolean().optional(),
      date: z.string().optional(),
      title: z.string().optional(),
    },
  }, markSessionDone);

  register('propose_weekly_plan', {
    title: 'Propose weekly plan (2-step)',
    description:
      'Validates a 7-day plan against the envelope. Returns diff + token, writes nothing.',
    inputSchema: { device: deviceArg, week_start: z.string().optional(), days: z.array(z.any()) },
  }, proposeWeeklyPlan);

  register('propose_calendar_edit', {
    title: 'Propose calendar edit (2-step)',
    description: 'Preview add/update/move/delete of sessions or race events. Returns diff + token.',
    inputSchema: { device: deviceArg, ops: z.array(z.any()) },
  }, proposeCalendarEdit);

  register('propose_coaching_rules_update', {
    title: 'Propose coaching rules update (2-step)',
    description: 'Preview planner prefs changes. Returns before/after diff + token.',
    inputSchema: { device: deviceArg, prefs: z.record(z.any()) },
  }, proposeCoachingRulesUpdate);

  register('commit_proposal', {
    title: 'Commit staged proposal',
    description: 'Commit exactly what a propose_* call returned, once, within 10 minutes.',
    inputSchema: { confirmation_token: z.string() },
  }, commitProposal);

  server.registerPrompt('morning_checkin', {
    title: 'Morning check-in',
    description: 'Read today through hua-node and explain it in plain language.',
    argsSchema: { device: z.string().optional() },
  }, ({ device }) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: `Call get_morning_checkin${device ? ` for ${device}` : ''} and get_coaching_rules. Quote the server numbers verbatim. Summarise sleep, resting HR, readiness, pain and today's sessions in under 150 words. Flag anything that argues for an easier day.`,
      },
    }],
  }));

  server.registerPrompt('review_my_week', {
    title: 'Review my week',
    description: 'Compare planned vs done and explain what to change next week.',
    argsSchema: { device: z.string().optional() },
  }, ({ device }) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: `Call get_coaching_rules, get_calendar (last 7 days) and get_wellness_trends${device ? ` for ${device}` : ''}. Quote server metrics verbatim. Say what was planned vs done, what the body is signalling, and one concrete change for next week. Do not invent numbers.`,
      },
    }],
  }));

  server.registerPrompt('plan_next_week', {
    title: 'Plan next week',
    description: 'Draft a week, validate it, then ask before committing.',
    argsSchema: { device: z.string().optional() },
  }, ({ device }) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: `Call get_coaching_rules and get_calendar${device ? ` for ${device}` : ''}. Build a Mon-Sun plan inside the envelope (block_phase, min_rest_days, AM/PM split, race-week caps). Call propose_weekly_plan, show the user the full diff and any violations, and only call commit_proposal after they explicitly confirm.`,
      },
    }],
  }));

  server.registerResource('athlete-context', 'huaband://athlete/context', {
    title: 'Athlete context',
    description: 'Compact read-only snapshot: profile (no DOB), block phase, guardrails, next race.',
    mimeType: 'application/json',
  }, async (uri) => {
    const dev = deviceOf(null);
    const profile = endurance.getProfile();
    const { prefs, env, ctx } = await contextAndEnvelope(dev);
    const body = {
      device: dev,
      profile: {
        sex: profile.sex || null,
        birth_year: profile.birth_year || null,
        height_cm: profile.height_cm ?? null,
        weight_kg: profile.weight_kg ?? null,
        vdot: profile.vdot?.current_vdot ?? null,
      },
      prefs,
      block_phase: env.block_phase,
      envelope: env,
      target_event: ctx.target_event,
      aimed_race_pace: ctx.aimed_race_pace,
      next_event: (ctx.events || [])[0] || null,
    };
    return {
      contents: [{
        uri: uri.href,
        mimeType: 'application/json',
        text: JSON.stringify(body, null, 2),
      }],
    };
  });

  return server;
}

function authorized(req, token) {
  const expected = token || store.API_TOKEN;
  if (!expected) return true;
  const auth = String(req.headers['authorization'] || '');
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
  const header = req.headers['x-huaband-token'];
  return bearer === expected || header === expected;
}

/** Stateless Streamable HTTP handler for /mcp. One server per request. */
function createMcpHttpHandler({ token } = {}) {
  return async function mcpHttpHandler(req, res) {
    if (!authorized(req, token)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unauthorized' }));
    }
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      try { transport.close(); } catch (_) {}
      try { server.close(); } catch (_) {}
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  };
}

module.exports = {
  buildServer,
  createMcpHttpHandler,
  TOOL_NAMES,
  INSTRUCTIONS,
};
