process.env.DATA_DIR = process.env.DATA_DIR || require('path').join(__dirname, '.tmp-test-iq');
const fs = require('fs');
const assert = require('assert');
const test = require('node:test');
const { after } = require('node:test');
const IQ = require('./running-iq');

test('responder: better economy at low cost', () => {
  const v = IQ.classifyExperiment({
    delta: { ef_easy_pct: 3.2, vdot: 0.4, decoupling_pct: -0.8 },
    cost: { adherence_pct: 92, avg_sleep_min: 420, pain_days: 0, rhr_drift_bpm: 1 },
  });
  assert.strictEqual(v.outcome, 'responder');
});

test('high_cost: pain or RHR drift eats the gain', () => {
  const v = IQ.classifyExperiment({
    delta: { ef_easy_pct: 2.0, vdot: 0.3, decoupling_pct: -0.5 },
    cost: { adherence_pct: 85, avg_sleep_min: 400, pain_days: 3, rhr_drift_bpm: 2 },
  });
  assert.strictEqual(v.outcome, 'high_cost');
});

test('neutral: flat markers with good adherence', () => {
  const v = IQ.classifyExperiment({
    delta: { ef_easy_pct: 0.2, vdot: 0, decoupling_pct: 0.1 },
    cost: { adherence_pct: 88, avg_sleep_min: 410, pain_days: 0, rhr_drift_bpm: 0 },
  });
  assert.strictEqual(v.outcome, 'neutral');
});

test('confounded: noisy adherence or sleep never discards the protocol', () => {
  const poorAdherence = IQ.classifyExperiment({
    delta: { ef_easy_pct: -2 },
    cost: { adherence_pct: 45, avg_sleep_min: 420, pain_days: 0, rhr_drift_bpm: 0 },
  });
  assert.strictEqual(poorAdherence.outcome, 'confounded');
  const poorSleep = IQ.classifyExperiment({
    delta: { ef_easy_pct: 3 },
    cost: { adherence_pct: 90, avg_sleep_min: 300, pain_days: 0, rhr_drift_bpm: 0 },
  });
  assert.strictEqual(poorSleep.outcome, 'confounded');
  assert.match(poorAdherence.reason, /retest/);
});

test('ledger keeps one active experiment and archives completed ones', () => {
  const started = IQ.startExperiment('IQ-DEV', {
    protocol: 'z2_aerobic_base',
    target_weeks: 3,
    baseline: { ef_easy: 1.2, vdot: 31.2 },
  });
  assert.strictEqual(started.ok, true);
  const done = IQ.finishExperiment('IQ-DEV', {
    delta: { ef_easy_pct: 2.5, vdot: 0.4 },
    cost: { adherence_pct: 90, avg_sleep_min: 420, pain_days: 0, rhr_drift_bpm: 1 },
  });
  assert.strictEqual(done.outcome, 'responder');
  const st = IQ.stateOf('IQ-DEV');
  assert.strictEqual(st.active_experiment, null);
  assert.strictEqual(st.completed_experiments.length, 1);
});

after(() => {
  try {
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  } catch (_) {}
});
