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

test('deterministic week alternates run and strength days', () => {
  const env = G.computeEnvelope(fakeCtx, prefs);
  const plan = ai.deterministicPlan(fakeCtx, env, prefs, fakeCtx.weekStart);
  const roles = plan.days.map((d) =>
    d.sessions.some((s) => s.type === 'run')
      ? 'run'
      : d.sessions.some((s) => s.type === 'calisthenics')
        ? 'strength'
        : 'rest',
  );
  for (let i = 1; i < roles.length; i++) {
    assert.ok(
      !(roles[i] === 'run' && roles[i - 1] === 'run'),
      'two consecutive run days: ' + roles.join(','),
    );
    if (roles[i] === 'strength') {
      assert.ok(roles[i - 1] === 'run', 'strength should follow a run: ' + roles.join(','));
    }
  }
  assert.strictEqual(roles[0], 'run');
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
