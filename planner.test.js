process.env.DATA_DIR = process.env.DATA_DIR || require('path').join(__dirname, '.tmp-test-data');
const fs = require('fs');
const assert = require('assert');
const test = require('node:test');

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
  // Heavy strength is standalone or rides a hard run day, never an easy run day.
  for (const d of plan.days) {
    if (!d.sessions.some((s) => s.type === 'calisthenics')) continue;
    const runs = d.sessions.filter((s) => s.type === 'run');
    if (!runs.length) continue;
    assert.ok(
      runs.every((s) => !easyIntensities.includes(s.intensity)),
      'strength rode an easy run day',
    );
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
