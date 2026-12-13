process.env.DATA_DIR = process.env.DATA_DIR || require('path').join(__dirname, '.tmp-test-data');
const fs = require('fs');
const assert = require('assert');
const test = require('node:test');

const store = require('./health-store');
const G = require('./planner-guardrails');
const ai = require('./ai-planner');

const fakeCtx = {
  weekStart: '2026-12-14',
  vdot: 30.5,
  paces: {
    E: { adjusted_sec_per_km: [434, 516] },
    T: { adjusted_sec_per_km: [379, 397] },
    I: { adjusted_sec_per_km: [343, 357] },
  },
  tsb: -4,
  sleep14_min: 400,
  twoWeekAvgKm: 20,
  safeMaxKm: 8,
  recentPain: null,
  daysToRace: 40,
};

const prefs = {
  runs_per_week: 4,
  quality_days: ['Wed', 'Sun'],
  calisthenics_per_week: 3,
  calisthenics_split: 'skill_strength',
  mobility_mode: 'post_run',
  rest_days: [],
};

test('Achilles 4/5 + short sleep forces easy_only and caps single run', () => {
  const env = G.computeEnvelope(
    { ...fakeCtx, sleep14_min: 320, recentPain: { site: 'achilles', soreness: 4 } },
    prefs,
  );
  assert.strictEqual(env.intensity_gate, 'easy_only');
  assert.strictEqual(env.quality_days.length, 0);
  assert.ok(env.max_single_run_km <= 5.01);
  assert.ok(env.pain_guard);
});

test('deterministic plan respects counts, caps and skill-strength defaults', () => {
  const env = G.computeEnvelope(fakeCtx, prefs);
  const plan = ai.deterministicPlan(fakeCtx, env, prefs, fakeCtx.weekStart);
  const check = ai.validatePlan(plan, env, prefs, fakeCtx.weekStart);
  assert.deepStrictEqual(check.errors, []);
  const runs = plan.days.flatMap((d) => d.sessions.filter((s) => s.type === 'run'));
  const cal = plan.days.flatMap((d) => d.sessions.filter((s) => s.type === 'calisthenics'));
  assert.strictEqual(runs.length, prefs.runs_per_week);
  assert.ok(cal.length >= prefs.calisthenics_per_week);
  assert.ok(check.totalKm <= env.max_weekly_km + 0.01);
  assert.ok(cal[0].details.includes('Planche lean'));
});

test('tight envelope: deterministic plan still respects the weekly cap', () => {
  const env = G.computeEnvelope(
    { ...fakeCtx, twoWeekAvgKm: 8, safeMaxKm: 4, recentPain: { site: 'achilles', soreness: 4 } },
    prefs,
  );
  const plan = ai.deterministicPlan(
    { ...fakeCtx, weekStart: '2026-12-14' },
    env,
    prefs,
    '2026-12-14',
  );
  const check = ai.validatePlan(plan, env, prefs, '2026-12-14');
  assert.deepStrictEqual(check.errors, []);
  assert.ok(check.totalKm <= env.max_weekly_km + 0.01, `${check.totalKm} > ${env.max_weekly_km}`);
});

test('deterministic week spaces hard days and rests at least min_rest_days', () => {
  const env = G.computeEnvelope(fakeCtx, prefs);
  const plan = ai.deterministicPlan(fakeCtx, env, prefs, fakeCtx.weekStart);
  const check = ai.validatePlan(plan, env, prefs, fakeCtx.weekStart);
  assert.deepStrictEqual(check.errors, []);
  const easyIntensities = ['easy', 'recovery', 'long_easy'];
  const quality = plan.days.map((d) =>
    d.sessions.some(
      (s) => s.type === 'run' && !easyIntensities.includes(s.intensity),
    ),
  );
  for (let i = 0; i < 7; i++) {
    assert.ok(
      !(quality[i] && quality[(i + 1) % 7]),
      'back-to-back quality run days: ' + quality.join(','),
    );
  }
  const rest = plan.days.filter((d) => d.day_intensity === 'rest').length;
  assert.ok(rest >= env.min_rest_days, `rest ${rest} < ${env.min_rest_days}`);
  // With AM/PM split, strength may ride an easy run day but never in the
  // same slot as the run.
  for (const d of plan.days) {
    const strength = d.sessions.filter((s) => s.type === 'calisthenics');
    if (!strength.length) continue;
    const runs = d.sessions.filter((s) => s.type === 'run');
    if (!runs.length) continue;
    const runSlots = runs.map((s) => s.slot).filter(Boolean);
    for (const s of strength) {
      assert.ok(s.slot && !runSlots.includes(s.slot), 'strength shares the run slot');
    }
  }
});

test('planner prefs default in and sanitise out-of-range input', () => {
  const fresh = ai.prefsOf('PREFS-TEST');
  assert.strictEqual(fresh.am_pm_split, true);
  assert.strictEqual(fresh.am_pm_order, 'auto');
  assert.strictEqual(fresh.min_rest_days, 1);
  assert.strictEqual(fresh.hard_days_hard, true);
  assert.strictEqual(fresh.custom_rule, '');
  // A payload from the previous release must not wipe the new keys, and bad
  // values are clamped instead of trusted.
  ai.savePrefs('PREFS-TEST', {
    runs_per_week: 5,
    min_rest_days: 9,
    custom_rule: 'x'.repeat(200),
    am_pm_order: 'nonsense',
    am_pm_split: false,
  });
  const p = ai.prefsOf('PREFS-TEST');
  assert.strictEqual(p.runs_per_week, 5);
  assert.strictEqual(p.min_rest_days, 3);
  assert.strictEqual(p.custom_rule.length, 160);
  assert.strictEqual(p.am_pm_order, 'auto');
  assert.strictEqual(p.am_pm_split, false);
  assert.strictEqual(p.quality_days.length, 2); // untouched legacy key
});

test('validator flags rest floor, duplicate slots and back-to-back quality', () => {
  const tightPrefs = { ...prefs, min_rest_days: 2, am_pm_split: true };
  const env = G.computeEnvelope(fakeCtx, tightPrefs);
  const at = (i) =>
    G.isoDate(
      new Date(Date.parse(fakeCtx.weekStart + 'T00:00:00Z') + i * 86400000),
    );
  const run = (extra = {}) => ({
    type: 'run',
    title: 'Run',
    intensity: 'easy',
    duration_min: 30,
    distance_km: 4,
    slot: 'morning',
    ...extra,
  });
  const plan = {
    days: [
      { date: at(0), sessions: [run({ intensity: 'threshold' })] },
      { date: at(1), sessions: [run({ intensity: 'threshold' })] },
      {
        date: at(2),
        sessions: [
          run(),
          { type: 'calisthenics', title: 'Strength', intensity: 'strength', slot: 'morning' },
        ],
      },
      { date: at(3), sessions: [] },
      { date: at(4), sessions: [] },
      { date: at(5), sessions: [] },
      { date: at(6), sessions: [] },
    ],
  };
  const out = ai.validatePlan(plan, env, tightPrefs, fakeCtx.weekStart);
  assert.ok(out.errors.some((e) => e.includes('back-to-back hard run days')));
  assert.ok(out.errors.some((e) => e.includes('two sessions in the morning slot')));
  assert.ok(out.errors.some((e) => e.includes('easy run day carries heavy strength')));
  // Four full rest days satisfy a floor of two.
  assert.ok(!out.errors.some((e) => e.includes('full rest')));

  const thin = {
    days: plan.days.map((d, i) => (i < 6 ? { ...d, sessions: [run()] } : d)),
  };
  const out2 = ai.validatePlan(thin, env, tightPrefs, fakeCtx.weekStart);
  assert.ok(out2.errors.some((e) => e.includes('full rest day(s), has 1')));
});

test('deterministic double days carry distinct AM/PM slots and stable ids', () => {
  for (const minRest of [1, 2, 3]) {
    const p = {
      ...prefs,
      min_rest_days: minRest,
      am_pm_split: true,
      runs_per_week: 4,
      calisthenics_per_week: 3,
    };
    const env = G.computeEnvelope(fakeCtx, p);
    const plan = ai.deterministicPlan(fakeCtx, env, p, fakeCtx.weekStart);
    const check = ai.validatePlan(plan, env, p, fakeCtx.weekStart);
    assert.deepStrictEqual(check.errors, [], `min_rest ${minRest}: ${check.errors}`);
    const rest = plan.days.filter((d) => d.day_intensity === 'rest').length;
    assert.ok(rest >= minRest, `min_rest ${minRest}: only ${rest} rest days`);
    const ids = new Set();
    let sessions = 0;
    for (const d of plan.days) {
      for (const s of d.sessions) {
        sessions++;
        assert.ok(
          s.session_id && s.session_id.startsWith(`${fakeCtx.weekStart}-${d.date}-`),
          `bad session_id ${s.session_id}`,
        );
        ids.add(s.session_id);
        if (d.sessions.length > 1 && s.type !== 'rest') {
          assert.ok(['morning', 'evening'].includes(s.slot), 'double day without a slot');
        }
      }
    }
    assert.strictEqual(ids.size, sessions, 'session_id must be unique');
  }
});

test('5-6 runs with a locked rest day still validate inside the cap', () => {
  for (const runs of [4, 5, 6]) {
    const tightPrefs = { ...prefs, runs_per_week: runs, rest_days: ['Wed'], calisthenics_per_week: 3 };
    const env = G.computeEnvelope(fakeCtx, tightPrefs);
    const plan = ai.deterministicPlan(fakeCtx, env, tightPrefs, fakeCtx.weekStart);
    const check = ai.validatePlan(plan, env, tightPrefs, fakeCtx.weekStart);
    assert.deepStrictEqual(check.errors, [], runs + ' runs: ' + check.errors);
    assert.ok(check.totalKm <= env.max_weekly_km + 0.01, `${runs}: ${check.totalKm} > ${env.max_weekly_km}`);
  }
});

test('validator rejects quality under easy_only and over-cap volume', () => {
  const env = G.computeEnvelope(
    { ...fakeCtx, recentPain: { site: 'achilles', soreness: 4 } },
    prefs,
  );
  const plan = {
    days: Array.from({ length: 7 }, (_, i) => ({
      date: new Date(Date.parse('2026-12-14T00:00:00Z') + i * 86400000)
        .toISOString()
        .slice(0, 10),
      sessions: [],
    })),
  };
  plan.days[0].sessions.push({
    type: 'run',
    intensity: 'threshold',
    distance_km: 12,
    title: 'Too hard',
  });
  const out = ai.validatePlan(plan, env, prefs, fakeCtx.weekStart);
  assert.strictEqual(out.ok, false);
  assert.ok(out.errors.some((e) => e.includes('single-run cap')));
  assert.ok(out.errors.some((e) => e.includes('easy_only')));
});

test('daily mobility never consumes a full rest day', () => {
  const p = { ...prefs, min_rest_days: 2, mobility_mode: 'daily' };
  const env = G.computeEnvelope(fakeCtx, p);
  const plan = ai.deterministicPlan(fakeCtx, env, p, fakeCtx.weekStart);
  const check = ai.validatePlan(plan, env, p, fakeCtx.weekStart);
  assert.deepStrictEqual(check.errors, []);
  const rest = plan.days.filter((d) => d.day_intensity === 'rest');
  assert.ok(rest.length >= 2, `only ${rest.length} full rest days`);
  for (const d of rest) {
    assert.strictEqual(d.sessions.length, 1);
    assert.strictEqual(d.sessions[0].type, 'rest');
  }
});

test('race week: race day is the hard run and the caps do not trim it', () => {
  const raceDate = '2026-12-17'; // Thursday of the 2026-12-14 week
  const raceEvent = {
    name: 'City 10K',
    date: raceDate,
    distance_km: 10,
    target_min: 50,
    goal_pace_sec_per_km: 300,
    days_to: 3,
  };
  const ctx = { ...fakeCtx, events: [raceEvent] };
  const p = { ...prefs, min_rest_days: 1 };
  const env = G.computeEnvelope(ctx, p);
  assert.strictEqual(env.race.index, 3);
  const plan = ai.deterministicPlan(ctx, env, p, ctx.weekStart);
  const raceDay = plan.days[3];
  const race = raceDay.sessions.find((s) => s.intensity === 'race');
  assert.ok(race, 'race session missing');
  assert.strictEqual(race.distance_km, 10);
  assert.strictEqual(race.pace_band, "5'00\"-5'00\"/km");
  assert.strictEqual(raceDay.day_intensity, 'hard');
  // Nothing heavy the day before, and no strength on the race day itself.
  assert.ok(!raceDay.sessions.some((s) => s.type === 'calisthenics'));
  assert.ok(!plan.days[2].sessions.some((s) => s.type === 'calisthenics'));
  assert.deepStrictEqual(
    ai.validatePlan(plan, env, p, ctx.weekStart).errors,
    [],
  );

  // A half marathon goal is exempt from the single-run cap and is not counted
  // as training volume.
  const halfEvent = { ...raceEvent, name: 'Half', distance_km: 21.1, target_min: 140 };
  const halfCtx = { ...fakeCtx, events: [halfEvent] };
  const halfEnv = G.computeEnvelope(halfCtx, p);
  const halfPlan = ai.deterministicPlan(halfCtx, halfEnv, p, halfCtx.weekStart);
  const halfCheck = ai.validatePlan(halfPlan, halfEnv, p, halfCtx.weekStart);
  assert.deepStrictEqual(halfCheck.errors, []);
  assert.ok(halfCheck.totalKm <= halfEnv.max_weekly_km + 0.01);
});

test('prompt carries the season, last week and the athlete rule', () => {
  const ctx = {
    ...fakeCtx,
    events: [
      { name: 'City 10K', date: '2026-12-17', distance_km: 10, target_min: 50, goal_pace_sec_per_km: 300, days_to: 3 },
      { name: 'Half in March', date: '2027-03-14', distance_km: 21.1, target_min: 140, goal_pace_sec_per_km: 397, days_to: 90 },
    ],
    lastWeek: { start: '2026-12-07', end: '2026-12-13', km: 12.4, long_run_km: 5, run_days: 3, rest_days: 4, planned_sessions: 6, done_sessions: 4, adherence_pct: 67 },
  };
  const p = { ...prefs, custom_rule: 'No running before 7am.' };
  const env = G.computeEnvelope(ctx, p);
  const messages = ai.buildMessages(ctx, env, p);
  const user = JSON.parse(messages[1].content);
  assert.strictEqual(user.custom_rule, 'No running before 7am.');
  assert.strictEqual(user.athlete_14d.events.length, 2);
  assert.strictEqual(user.athlete_14d.events[1].goal_pace_sec_per_km, 397);
  assert.strictEqual(user.athlete_14d.last_week.adherence_pct, 67);
  assert.ok(messages[0].content.includes('RACE CALENDAR'));
});

test('block phases map deterministically from the calendar', () => {
  const weekStart = '2026-12-14';
  const race = (date, extra = {}) => ({
    id: 'ev-' + date,
    name: 'Race',
    date,
    distance_km: 21.1,
    priority: 'A',
    target_time_s: 8400,
    aimed_pace_s_km: 398,
    ...extra,
  });
  assert.strictEqual(G.blockPhase(weekStart, []).phase, 'base');
  assert.strictEqual(
    G.blockPhase(weekStart, [race('2026-12-17')]).phase,
    'race_week',
  );
  assert.strictEqual(
    G.blockPhase(weekStart, [race('2026-12-24')]).phase,
    'prep_taper',
  );
  assert.strictEqual(
    G.blockPhase(weekStart, [race('2027-01-05')]).phase,
    'peak',
  );
  assert.strictEqual(
    G.blockPhase(weekStart, [race('2027-02-01')]).phase,
    'build',
  );
  assert.strictEqual(
    G.blockPhase(weekStart, [race('2027-06-01')]).phase,
    'base',
  );
  const recovery = G.blockPhase(weekStart, [race('2026-12-10')]);
  assert.strictEqual(recovery.phase, 'recovery');
  assert.strictEqual(recovery.days_out, 4);
});

test('race week: half distance kept, training km capped, strength dropped', () => {
  const event = {
    id: 'ev-half',
    name: 'Twincity Half',
    date: '2026-12-17',
    distance_km: 21.1,
    priority: 'A',
    target_time_s: 8400,
    aimed_pace_s_km: 398,
    predicted_pace_s_km: 393,
    predicted_time_s: 8295,
  };
  const p = { ...prefs, min_rest_days: 1 };
  const ctx = {
    ...fakeCtx,
    block_phase: 'race_week',
    events: [event],
    previous_month: { avg_km_4w: 20, needs_absorption_week: false },
    current_week: { km: 12 },
  };
  const env = G.computeEnvelope(ctx, p);
  assert.strictEqual(env.block_phase, 'race_week');
  assert.strictEqual(env.race.index, 3);
  assert.strictEqual(env.lower_body_strength, 'drop');
  assert.strictEqual(env.calisthenics_per_week, 0);
  assert.ok(env.non_race_km_cap > 0 && env.non_race_km_cap <= 9);

  const plan = ai.deterministicPlan(ctx, env, p, ctx.weekStart);
  const raceDay = plan.days[3];
  const race = raceDay.sessions.find((x) => x.intensity === 'race');
  assert.ok(race, 'race session missing');
  assert.strictEqual(race.distance_km, 21.1);
  assert.strictEqual(race.pace_band, "6'38\"-6'38\"/km");
  const trainKm = plan.days.reduce(
    (n, d) =>
      n +
      d.sessions
        .filter((x) => x.type === 'run' && x.intensity !== 'race')
        .reduce((m, x) => m + (Number(x.distance_km) || 0), 0),
    0,
  );
  assert.ok(trainKm <= env.non_race_km_cap + 0.01, `train km ${trainKm}`);
  assert.ok(
    plan.days.every((d) => !d.sessions.some((x) => x.type === 'calisthenics')),
    'race week must not carry the heavy block',
  );
  assert.ok(!plan.days[2].sessions.some((x) => x.type === 'calisthenics'));
  assert.deepStrictEqual(ai.validatePlan(plan, env, p, ctx.weekStart).errors, []);
});

test('absorption week trims a build cap instead of adding volume', () => {
  const ctx = {
    ...fakeCtx,
    block_phase: 'build',
    events: [],
    previous_month: { avg_km_4w: 20, needs_absorption_week: true },
  };
  const env = G.computeEnvelope(ctx, prefs);
  assert.strictEqual(env.block_phase, 'build');
  assert.ok(
    Math.abs(env.max_weekly_km - 16) <= 0.11,
    `expected ~16 km, got ${env.max_weekly_km}`,
  );
  const fresh = G.computeEnvelope(
    { ...ctx, previous_month: { avg_km_4w: 20, needs_absorption_week: false } },
    prefs,
  );
  assert.ok(fresh.max_weekly_km > env.max_weekly_km);
});

test('a malformed short plan returns violations instead of throwing', () => {
  const env = G.computeEnvelope(fakeCtx, prefs);
  const out = ai.validatePlan(
    { days: [{ date: '2026-12-14', sessions: [] }] },
    env,
    prefs,
    fakeCtx.weekStart,
  );
  assert.strictEqual(out.ok, false);
  assert.ok(out.errors.some((e) => e.includes('exactly 7 entries')));
});

test('bedtime consistency wraps midnight and ignores naps', () => {
  const at = (date, hhmm) => Date.parse(date + 'T' + hhmm + ':00+08:00') / 1000;
  const nights = [
    { date: '2026-12-10', startTs: at('2026-12-10', '23:30'), endTs: at('2026-12-10', '23:30') + 8 * 3600, asleep: 420 },
    { date: '2026-12-11', startTs: at('2026-12-11', '00:15'), endTs: at('2026-12-11', '00:15') + 8 * 3600, asleep: 400 },
    { date: '2026-12-12', startTs: at('2026-12-12', '23:45'), endTs: at('2026-12-12', '23:45') + 8 * 3600, asleep: 430 },
    // A 20-minute afternoon nap is not a bedtime.
    { date: '2026-12-13', startTs: at('2026-12-13', '13:44'), endTs: at('2026-12-13', '13:44') + 8 * 3600, asleep: 20 },
  ];
  const q = G.sleepQualityStats(nights, 7, '2026-12-13');
  assert.ok(q.bedtime_consistency_sd_min < 30, 'wrapped SD ' + q.bedtime_consistency_sd_min);
  assert.strictEqual(q.nights, 4);
});

test('dismissed dry-run weeks never block scheduled generation', () => {
  const dev = 'CRON-TEST';
  store.append('ai_weekly_plans', dev, [
    { week_start: '2027-01-18', status: 'dismissed', source: 'deepseek' },
  ]);
  assert.strictEqual(ai.weekAlreadyPlanned(dev, '2027-01-18'), false);
  store.append('ai_weekly_plans', dev, [
    { week_start: '2027-01-18', status: 'draft', source: 'deepseek', created_at: 2 },
  ]);
  assert.strictEqual(ai.weekAlreadyPlanned(dev, '2027-01-18'), true);
  store.append('ai_weekly_plans', dev, [
    { week_start: '2027-01-18', status: 'dismissed', source: 'deepseek', created_at: 3 },
  ]);
  assert.strictEqual(
    ai.weekAlreadyPlanned(dev, '2027-01-18'),
    false,
    'a newer dismissal frees the week',
  );
});

test('non-object prefs never persist numeric junk keys', () => {
  ai.savePrefs('PREFS-JUNK', 'abc');
  const prefs = ai.prefsOf('PREFS-JUNK');
  assert.strictEqual('0' in prefs, false);
  assert.strictEqual('1' in prefs, false);
  assert.strictEqual(prefs.runs_per_week, 4);
});

test('invalid week_start is rejected, not a 500', async () => {
  await assert.rejects(
    ai.generate('WEEK-GUARD', { weekStart: 'not-a-date', force: true }),
    /week_start must be YYYY-MM-DD/,
  );
  assert.strictEqual(G.isValidIsoDate('2027-01-18'), true);
  assert.strictEqual(G.isValidIsoDate('2026-13-40'), false);
  assert.strictEqual(G.isValidIsoDate('2026-02-30'), false);
  assert.strictEqual(G.isValidIsoDate(''), false);
});

test('valley week cuts volume even with positive TSB', () => {
  const ctx = {
    ...fakeCtx,
    tsb: 12,
    block_phase: 'build',
    previous_month: { avg_km_4w: 20, needs_absorption_week: false },
    wave: { wave_pattern: '3:1', wave_week: 2, load_weeks: 3, is_valley_week: false },
  };
  const load = G.computeEnvelope(ctx, prefs);
  const valley = G.computeEnvelope(
    { ...ctx, wave: { ...ctx.wave, wave_week: 4, is_valley_week: true } },
    prefs,
  );
  assert.ok(valley.max_weekly_km < load.max_weekly_km, 'valley must cut the cap');
  assert.ok(
    valley.max_weekly_km <= load.max_weekly_km * 0.8,
    `valley ${valley.max_weekly_km} vs load ${load.max_weekly_km}`,
  );
  assert.ok(valley.quality_days.length <= 1);
});

test('caffeine is gated, capped by weight, and off in valleys', () => {
  const policy = G.ergogenicPolicy({
    weightKg: 90,
    sleepDebt: false,
    easyOnly: false,
    prefs: { caffeine_enabled: true },
  });
  assert.strictEqual(policy.caffeine.optional_dose_mg, 270);
  assert.strictEqual(
    G.sessionCaffeineAllowed('morning', 'threshold', { policy }),
    true,
  );
  assert.strictEqual(
    G.sessionCaffeineAllowed('morning', 'easy', { policy }),
    false,
  );
  assert.strictEqual(
    G.sessionCaffeineAllowed('evening', 'threshold', { policy }),
    false,
  );
  assert.strictEqual(
    G.sessionCaffeineAllowed('morning', 'threshold', { policy, valley: true }),
    false,
  );
  const heavy = G.ergogenicPolicy({
    weightKg: 140,
    sleepDebt: false,
    easyOnly: false,
    prefs: {},
  });
  assert.strictEqual(heavy.caffeine.optional_dose_mg, 350);
  const debt = G.ergogenicPolicy({
    weightKg: 70,
    sleepDebt: true,
    easyOnly: false,
    prefs: {},
  });
  assert.strictEqual(debt.caffeine.blocked_reason, 'sleep_debt');
  assert.strictEqual(
    G.sessionCaffeineAllowed('morning', 'threshold', { policy: debt }),
    false,
  );
});

test('PM sessions carry the pre-bedtime finish_by and the validator enforces it', () => {
  const p = { ...prefs, target_bedtime: '23:00', am_pm_order: 'strength_am_run_pm' };
  const env = G.computeEnvelope({ ...fakeCtx }, p);
  assert.strictEqual(env.pm_finish_by, '20:15');
  const plan = ai.deterministicPlan(fakeCtx, env, p, fakeCtx.weekStart);
  for (const d of plan.days) {
    for (const s of d.sessions) {
      if (s.slot === 'evening') assert.strictEqual(s.finish_by, '20:15');
    }
  }
  assert.deepStrictEqual(ai.validatePlan(plan, env, p, fakeCtx.weekStart).errors, []);

  const broken = JSON.parse(JSON.stringify(plan));
  const pm = broken.days
    .flatMap((d) => d.sessions)
    .find((s) => s.slot === 'evening');
  pm.finish_by = '22:45';
  const out = ai.validatePlan(broken, env, p, fakeCtx.weekStart);
  // finish_by is derived, so the validator normalises it instead of failing.
  assert.deepStrictEqual(out.errors, []);
  const fixed = out.days.flatMap((d) => d.sessions).find((s) => s.slot === 'evening');
  assert.strictEqual(fixed.finish_by, env.pm_finish_by);
});

test('generate without API key falls back to deterministic and accepts into sessions', async () => {
  delete process.env.DEEPSEEK_API_KEY;
  const out = await ai.generate('PLANNER-TEST', { weekStart: '2026-12-14', force: true });
  assert.strictEqual(out.plan.source, 'deterministic');
  const accepted = ai.accept('PLANNER-TEST');
  assert.strictEqual(accepted.ok, true);
  assert.ok(accepted.sessions > 0);
  const rows = ai.sessionsInRange('PLANNER-TEST', '2026-12-14', '2026-12-20');
  assert.ok(rows.some((r) => r.type === 'run'));
  assert.ok(rows.some((r) => r.type === 'calisthenics'));
  try {
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  } catch (_) {}
});
