'use strict';

const assert = require('assert');
const S = require('./science');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('  OK:', name);
}

console.log('Running hua-node/science.test.js...');

test('Minetti GAP flat = 1.0x, uphill > 1.0x, steep downhill damped', () => {
  assert(Math.abs(S.minettiCost(0) - 3.6) < 1e-6);
  assert(S.gapSpeed(3.0, 0.08) > 4.2); // +8% uphill much harder
  const gMinus10 = S.minettiCost(-0.10);
  const gMinus25 = S.minettiCost(-0.25);
  assert(gMinus25 > gMinus10, 'steep downhill should dampen savings toward flat cost');
});

test('Magnus dew point & tropical heat penalty', () => {
  const h = S.heatAdjustment(29.4, 78, false);
  assert(h.dew_point_c > 24.5 && h.dew_point_c < 26.0, `unexpected Td=${h.dew_point_c}`);
  assert(h.heat_penalty_pct >= 5.5 && h.heat_penalty_pct <= 7.5, `unexpected penalty=${h.heat_penalty_pct}`);
  const hInt = S.heatAdjustment(29.4, 78, true);
  assert(Math.abs(hInt.heat_penalty_pct - h.heat_penalty_pct / 2) <= 0.11);
  assert.strictEqual(S.heatAdjustment(14, 50).heat_penalty_pct, 0);
});

test('Daniels VDOT matches known 5K benchmarks (30:17 -> ~30.7, 20:00 -> ~49.8)', () => {
  const v30 = S.vdotFromRace(5000, 30 * 60 + 17);
  assert(v30 > 29.5 && v30 < 32.0, `30:17 5K VDOT=${v30}`);
  const v20 = S.vdotFromRace(5000, 20 * 60);
  assert(v20 > 48.5 && v20 < 51.0, `20:00 5K VDOT=${v20}`);
  // Round-trip race predictor
  const pred5k = S.predictTimeForVdot(v30, 5000);
  assert(Math.abs(pred5k - (30 * 60 + 17)) <= 5, `round-trip 5K=${pred5k}`);
  // Riegel cross-check: a 5K scales to a slower 10K and marathon
  const tenK = S.riegelPredict(5000, 30 * 60 + 17, 10000);
  const marathon = S.riegelPredict(5000, 30 * 60 + 17, 42195);
  assert(tenK > 30 * 60 + 17 && marathon > tenK, 'distance scaling must be monotonic');
  // The invented shape penalty is gone: predictTimeForVdot takes no shape arg
  assert.strictEqual(S.predictTimeForVdot.length, 2, 'predictTimeForVdot(vdot, distanceM)');
});

test('VDOT training paces return E/M/T/I/R and slow down in tropical heat', () => {
  const p = S.vdotTrainingPaces(31.0, 30, 78);
  assert(p.zones.E.base_sec_per_km[0] > p.zones.T.base_sec_per_km[0]);
  assert(p.zones.E.adjusted_sec_per_km[0] > p.zones.E.base_sec_per_km[0]);
});

test('Cadence-lock detector flags >=20s lock and auto-scales Strava half-cadence', () => {
  const timeS = [];
  const hr = [];
  const cad = [];
  for (let i = 0; i < 60; i++) {
    timeS.push(i);
    // Strava half-cadence 85 -> 170 spm; HR locked to 171 for 25s
    cad.push(85);
    hr.push(i >= 10 && i < 35 ? 171 : 142);
  }
  const res = S.detectCadenceLock(timeS, hr, cad);
  assert.strictEqual(res.windows.length, 1);
  assert(res.cadence_lock_s >= 24);
  assert(res.suspect[20] === true && res.suspect[5] === false);
});

test('Elevation hysteresis ignores <3m GPS jitter and sums real climbs', () => {
  const flatJitter = Array.from({ length: 60 }, (_, i) => 50 + (i % 2 === 0 ? 1.0 : -1.0));
  assert.strictEqual(S.computeElevation(flatJitter, 3.0).elev_gain_m, 0);
  const climb = Array.from({ length: 60 }, (_, i) => 50 + i * 0.5); // +29.5m
  assert(S.computeElevation(climb, 3.0).elev_gain_m > 20);
});

test('Banister TRIMP & PMC decay cleanly across rest days and cap Monotony', () => {
  const tr = S.computeTrimp({ avgHr: 155, durationS: 2700, hrMax: 195, rhr: 52, sex: 'male' });
  assert(tr > 40 && tr < 120, `TRIMP=${tr}`);
  const days = [];
  for (let i = 0; i < 14; i++) {
    days.push({ date: `2026-12-${String(i + 1).padStart(2, '0')}`, run_load: i < 7 ? 50 : 0, total_load: i < 7 ? 50 : 0 });
  }
  const pmc = S.computePmcSeries(days);
  assert(pmc[6].monotony_7d === 5.0 && pmc[6].monotony_flag === true, 'identical daily load triggers monotony cap');
  assert(pmc[13].run_atl < pmc[6].run_atl, 'rest week decays ATL');
  assert(pmc[13].monotony_7d === 0, 'full rest week has 0 monotony, no NaN');
});

test('Aerobic Decoupling detects cardiac drift on >=45m steady runs', () => {
  const pts = [];
  for (let t = 0; t <= 3600; t += 10) {
    // Same speed 2.8 m/s, HR drifts from 145 in first half to 160 in second half (~9.4% drift)
    const hr = t < 2100 ? 145 : 160;
    pts.push({ t_s: t, gap_mps: 2.8, hr_bpm: hr, hr_suspect: false });
  }
  const dec = S.computeDecoupling(pts);
  assert.strictEqual(dec.eligible, true);
  assert(dec.pa_hr_pct > 7 && dec.pa_hr_pct < 12, `pa_hr=${dec.pa_hr_pct}`);
  assert.strictEqual(dec.rating, 'moderate');
});

test('SRI handles identical sleep (100) and skips unworn null nights cleanly', () => {
  const mk = (start, end) => {
    const v = new Uint8Array(1440);
    for (let i = start; i < end; i++) v[i] = 1;
    return v;
  };
  assert.strictEqual(S.sleepRegularityIndex([mk(0, 420), mk(0, 420)]), 100);
  assert.strictEqual(S.sleepRegularityIndex([mk(0, 420), null, mk(0, 420)]), null);
  assert.strictEqual(S.sleepRegularityIndex([mk(0, 420), mk(0, 420), null]), 100);
});

test('Readiness requires >=2 flags for dial_back and handles null HRV cleanly', () => {
  const ok = S.computeReadiness({ rhr: 51, rhrMean60: 52, rhrSd60: 2, tstMin: 440, sri14d: 85, tsb: 2, monotony7d: 1.2, monotonyFlag: false });
  assert.strictEqual(ok.readiness.band, 'ready');
  assert.strictEqual(ok.readiness.drivers.hrv_component, null);
  const bad = S.computeReadiness({ rhr: 56, rhrMean60: 52, rhrSd60: 2, tstMin: 320, sri14d: 60, tsb: -25, monotony7d: 2.3, monotonyFlag: true });
  assert.strictEqual(bad.readiness.band, 'dial_back');
  assert(bad.readiness.multi_signal_flags.length >= 2);
});

test('Plews 7d ln(rMSSD) + CV% and 4-driver Readiness rebalance when HRV present', () => {
  const hist = [3.8, 3.82, 3.79, 3.81, 3.80, 3.78, 3.50]; // sudden drop on day 7
  const p = S.plewsHrvStatus(hist);
  assert(p.ln_rmssd_7d != null && p.cv_7d_pct > 0);
  const rdy = S.computeReadiness({
    rhr: 51, rhrMean60: 52, rhrSd60: 2,
    tstMin: 440, sri14d: 85, tsb: 2, monotony7d: 1.2, monotonyFlag: false,
    lnRmssd: 3.50, lnRmssdMean60: 3.80, lnRmssdSd60: 0.10,
  });
  assert(rdy.readiness.drivers.hrv_component != null, '4th HRV driver active');
  assert(rdy.readiness.multi_signal_flags.includes('suppressed_hrv_1sd'));
});

console.log(`ALL ${passed} SCIENCE TESTS PASSED!`);

test('kmSplits cuts at kilometre boundaries and flags the partial tail', () => {
  // 5 m per second for 600 s = 3 km, one point per 5 s.
  const t = [];
  const d = [];
  const hr = [];
  for (let i = 0; i <= 120; i++) {
    t.push(i * 5);
    d.push(i * 25);
    hr.push(150);
  }
  const out = S.kmSplits(t, d, hr, [], []);
  assert.strictEqual(out.length, 3);
  assert.deepStrictEqual(out.map((x) => x.km), [1, 2, 3]);
  assert.ok(out.every((x) => x.pace_s_per_km === 200));
  // Boundary points start the next bucket, so each split covers one sample less.
  assert.ok(out.every((x) => x.distance_m > 900 && x.distance_m <= 1000));
  assert.strictEqual(out[2].partial, false);
  assert.strictEqual(S.kmSplits([], [], [], [], []).length, 0);
});

test('split elevation gain sums to the headline gain', () => {
  const t = [];
  const d = [];
  const alt = [];
  for (let i = 0; i < 400; i++) {
    t.push(i);
    d.push(i * 15);
    alt.push(80 + Math.sin(i / 9) * 7 + (i % 13) * 0.1);
  }
  const e = S.computeElevation(alt, 3);
  const splits = S.kmSplits(t, d, [], e.smoothed_alt, [], 3);
  const sum = splits.reduce((a, x) => a + x.elev_gain_m, 0);
  assert.ok(Math.abs(sum - e.elev_gain_m) < 0.5, sum + ' vs ' + e.elev_gain_m);
});
