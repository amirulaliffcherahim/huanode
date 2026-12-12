const test = require('node:test');
const assert = require('node:assert');
const P = require('./percentiles.js');

test('FRIEND percentile interpolates and never extrapolates', () => {
  const mid = P.vo2maxPercentile({ vo2max: 48.0, sex: 'male', age: 25 });
  assert.strictEqual(mid.percentile, 50);
  const low = P.vo2maxPercentile({ vo2max: 20, sex: 'male', age: 25 });
  assert.strictEqual(low.percentile, null);
  const missing = P.vo2maxPercentile({ vo2max: 40, sex: null, age: 25 });
  assert.strictEqual(missing.percentile, null);
});

test('RunRepeat: faster time means higher percentile', () => {
  const slow = P.speedPercentile({ seconds: 1888, distance: '5k', sex: 'male' });
  const fast = P.speedPercentile({ seconds: 1406, distance: '5k', sex: 'male' });
  assert.strictEqual(slow.percentile, 50);
  assert.strictEqual(fast.percentile, 10);
  assert.ok(fast.percentile < slow.percentile);
});

test('Malaysian BMI note never invents a percentile', () => {
  const out = P.bmiLocal(24.0);
  assert.strictEqual(out.percentile, null);
  assert.match(out.note, /45\.6 %/);
});
