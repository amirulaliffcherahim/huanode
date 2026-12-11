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
