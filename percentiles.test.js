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

test('RunRepeat: faster time means HIGHER percentile (same direction as VO2max)', () => {
  const slow = P.speedPercentile({ seconds: 1888, distance: '5k', sex: 'male' });
  const fast = P.speedPercentile({ seconds: 1406, distance: '5k', sex: 'male' });
  // 50th-percentile finish time beats half the field; the 10th-percentile time
  // beats 90 % of it.
  assert.strictEqual(slow.percentile, 50);
  assert.strictEqual(fast.percentile, 90);
  assert.ok(fast.percentile > slow.percentile);
  // Real numbers from the Dec 11 run: 30:16 5K, 1:02:56 10K, 2:19:22 half.
  const five = P.speedPercentile({ seconds: 1816, distance: '5k', sex: 'male' });
  const ten = P.speedPercentile({ seconds: 3776, distance: '10k', sex: 'male' });
  const half = P.speedPercentile({ seconds: 8362, distance: 'hm', sex: 'male' });
  assert.ok(five.percentile > 50);
  assert.ok(ten.percentile < 40);
  assert.ok(half.percentile < ten.percentile);
});

test('Malaysian BMI note never invents a percentile', () => {
  const out = P.bmiLocal(24.0);
  assert.strictEqual(out.percentile, null);
  assert.match(out.note, /45\.6 %/);
});

test('percentile report memoises per device and invalidates on write', async () => {
  let calls = 0;
  const build = async () => ({ n: ++calls });
  const first = await P.cachedReport('DEV-A', build);
  const second = await P.cachedReport('DEV-A', build);
  const other = await P.cachedReport('DEV-B', build);
  assert.strictEqual(first.n, 1);
  assert.strictEqual(second.n, 1, 'same device must reuse the report');
  assert.strictEqual(other.n, 2, 'devices must not share a cache entry');
  P.invalidateReportCache('DEV-A');
  const after = await P.cachedReport('DEV-A', build);
  assert.strictEqual(after.n, 3, 'invalidate must force a rebuild');
});
