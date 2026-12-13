process.env.DATA_DIR =
  process.env.DATA_DIR || require('path').join(__dirname, '.tmp-test-series');
const fs = require('fs');
const assert = require('assert');
const test = require('node:test');
const { after } = require('node:test');

const store = require('./health-store');
const { handleAnalytics, handleMetricSeries } = require('./analytics');

const DEV = 'SERIES-TEST';
const TZ = 8 * 3600;
const now = Math.floor(Date.now() / 1000);
const q = (o) => new URLSearchParams({ device: DEV, ...o });

test('metric series: today returns 24 hourly buckets with averages', () => {
  const hour = Math.floor((now + TZ) / 3600) % 24;
  const ts = Math.floor(now / 3600) * 3600 + 60; // a minute into this hour
  store.append('samples', DEV, [
    { ts, hr: 60, steps: 100 },
    { ts: ts + 20, hr: 80, steps: 100 },
  ]);
  const out = handleMetricSeries(q({ metric: 'hr', period: 'today' }));
  assert.strictEqual(out.buckets.length, 24);
  const b = out.buckets[hour];
  assert.strictEqual(b.value, 70);
  assert.strictEqual(b.min, 60);
  const steps = handleMetricSeries(q({ metric: 'steps', period: 'today' }));
  assert.strictEqual(steps.buckets[hour].value, 200);
});

test('metric series: 7d window is exactly 7 local days', () => {
  const old = now - 10 * 86400;
  const recent = now - 86400;
  const mid = now - 5 * 86400;
  store.append('samples', DEV + '-7D', [
    { ts: old, hr: 55 },
    { ts: mid, hr: 60 },
    { ts: recent, hr: 65 },
  ]);
  const out = handleMetricSeries(
    new URLSearchParams({ device: DEV + '-7D', metric: 'hr', period: '7d' }),
  );
  assert.strictEqual(out.buckets.length, 2);
  assert.ok(out.buckets.every((b) => b.detail >= out.buckets[0].detail));
  assert.strictEqual(out.totals.count, 2);
});

test('avgSteps28d stays null until 14 days of history', () => {
  const dev = DEV + '-STEPS';
  const rows = [];
  for (let i = 0; i < 8; i++) rows.push({ ts: now - i * 86400 - 3600, steps: 5000 });
  store.append('samples', dev, rows);
  store.append('totals', dev, [{ day: new Date((now + TZ) * 1000).toISOString().slice(0, 10), steps: 5000 }]);
  assert.strictEqual(handleAnalytics(q({ device: dev, days: 30 })).baselines.avgSteps28d, null);
  for (let i = 8; i < 20; i++) rows.push({ ts: now - i * 86400 - 3600, steps: 5000 });
  store.append('samples', dev, rows.slice(8));
  assert.strictEqual(handleAnalytics(q({ device: dev, days: 30 })).baselines.avgSteps28d, 5000);
});

test('run-calibrated VDOT is the primary VO2; RHR estimate is labelled', () => {
  const dev = 'VO2-TEST';
  store.append('samples', dev, [
    { ts: now - 3600, hr: 140, rhr: 52, spo2: 97, steps: 500 },
    { ts: now - 86400, hr: 60, rhr: 52, spo2: 97, steps: 500 },
  ]);
  const out = handleAnalytics(
    new URLSearchParams({ device: dev, days: '30' }),
    { vdot: 30.5 },
  );
  assert.strictEqual(out.physiology.vo2Max, 30.5);
  assert.ok(
    typeof out.physiology.vo2_rhr_estimate === 'number',
    'RHR estimate must still be published under its own key',
  );
});

after(() => {
  try {
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  } catch (_) {}
});
