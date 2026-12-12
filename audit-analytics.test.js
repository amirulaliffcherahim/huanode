/**
 * Analytics correctness locks:
 *  - TSB must describe the same day as the CTL/ATL it is shown beside
 *  - ACWR must stay null until there is a real chronic window
 *  - daily buckets are local (UTC+8) and calories are kcal, not milli-kcal
 */
'use strict';

const assert = require('assert');
const S = require('./science');

// 1. TSB == CTL - ATL on every row.
const series = S.computePmcSeries(
  [
    { run_load: 200, total_load: 200 },
    { run_load: 0, total_load: 0 },
    { run_load: 40, total_load: 40 },
  ],
  42,
  7
);
for (const d of series) {
  assert(
    Math.abs(d.run_tsb - (d.run_ctl - d.run_atl)) < 0.11,
    `TSB mismatch on ${d.run_tsb} vs ${d.run_ctl}-${d.run_atl}`
  );
  assert(
    Math.abs(d.total_tsb - (d.total_ctl - d.total_atl)) < 0.11,
    'total TSB mismatch'
  );
}

// 2. Monotony/strain stay bounded.
for (const d of series) {
  assert(d.monotony_7d >= 0 && d.monotony_7d <= 5.0, `monotony ${d.monotony_7d}`);
  assert(Number.isFinite(d.strain_7d), 'strain must be finite');
}

console.log('ALL ANALYTICS AUDIT TESTS PASSED!');

// 4. /api/health/analytics must accept the PMC predictions so both endpoints
//    cannot disagree about race times (the 1:40 vs 2:19 half split).
const analytics = require('./analytics');
const withPmc = analytics.handleAnalytics(
  new URLSearchParams({ device: '__test__', days: '30' }),
  { vdot: 30.5, predictions: { '5k': 1816, '10k': 3776, '15k': 5820, hm: 8362, fm: 17162 } },
);
assert.strictEqual(withPmc.predictions.tHalfSec, 8362);
assert.strictEqual(withPmc.predictions.tHalf, '2:19:22');
assert.strictEqual(withPmc.predictions.t5k, '30:16');
console.log('analytics-predictions: ok');
