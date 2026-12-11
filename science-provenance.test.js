/**
 * Provenance & model tests: every derived metric must be either peer-reviewed,
 * a named convention, or explicitly flagged as our heuristic. Also locks the
 * race-prediction maths (Riegel 1981 + Daniels 1979) so it cannot drift.
 */
'use strict';

const assert = require('assert');
const S = require('./science');

// 1. Every citation is classified and named.
const classes = new Set(['peer', 'convention', 'heuristic']);
for (const [key, c] of Object.entries(S.CITATIONS)) {
  assert(classes.has(c.class), `${key} has invalid class ${c.class}`);
  assert(typeof c.ref === 'string' && c.ref.length > 8, `${key} needs a reference`);
}

// The metrics the UI shows must all be covered.
for (const key of [
  'gap', 'vdot', 'vo2_from_pace', 'race_prediction', 'vo2max_hr_ratio',
  'trimp', 'monotony_strain', 'tid', 'sleep_regularity', 'hrv_rolling',
  'ctl_atl', 'efficiency_factor', 'decoupling', 'marathon_shape',
  'heat_penalty', 'readiness',
]) {
  assert(S.CITATIONS[key], `missing citation for ${key}`);
}
assert.strictEqual(S.CITATIONS.gap.class, 'peer');
assert.strictEqual(S.CITATIONS.race_prediction.class, 'peer');
assert.strictEqual(S.CITATIONS.readiness.class, 'heuristic', 'readiness is our composite');
assert.strictEqual(S.CITATIONS.heat_penalty.class, 'heuristic', 'heat table is ours');

// 2. Riegel exponent steps by distance (Vickers & Vertosick 2016).
assert.strictEqual(S.riegelExponent(5000), 1.06);
assert.strictEqual(S.riegelExponent(10000), 1.06);
assert.strictEqual(S.riegelExponent(21097.5), 1.07);
assert.strictEqual(S.riegelExponent(42195), 1.08);

// 3. Riegel 5K 15:00 -> marathon is about x9.84 at k=1.06, x10.04 at k=1.08.
const m = S.riegelPredict(5000, 900, 42195);
assert(m > 8800 && m < 9200, `5k->marathon out of range: ${m}`);

// 4. Daniels VDOT round-trip: VDOT from a 5K must predict that 5K back.
const vdot = S.vdotFromRace(5000, 1200);
assert(vdot > 20 && vdot < 85);
const back = S.predictTimeForVdot(vdot, 5000);
assert(Math.abs(back - 1200) <= 5, `VDOT round-trip drifted: ${back} vs 1200`);

// 5. Longer distances get slower, never faster.
const races = S.predictRaces({ distanceM: 5000, timeS: 1200 });
const order = ['5k', '10k', '15k', 'hm', 'm'];
for (let i = 1; i < order.length; i++) {
  assert(
    races.times[order[i]].seconds > races.times[order[i - 1]].seconds,
    `${order[i]} should be slower than ${order[i - 1]}`
  );
}

// 6. Both models are reported, and disagreement is surfaced.
const mar = races.times.m;
assert(mar.daniels_s && mar.riegel_s && mar.disagreement_pct != null);
assert(mar.provenance.class === 'peer');

// 7. Running form: no gait data -> null, and nothing is imputed.
assert.strictEqual(S.summariseForm([]), null);
assert.strictEqual(S.summariseForm([{ cadence_spm: null }]), null);
const form = S.summariseForm([
  { cadence_spm: 170, stride_mm: 1300, ground_contact_ms: 240, vertical_oscillation_mm: 82, fore_pct: 20, mid_pct: 60, back_pct: 20 },
  { cadence_spm: 172, stride_mm: 1320, ground_contact_ms: 236, vertical_oscillation_mm: 78, fore_pct: 22, mid_pct: 58, back_pct: 20 },
], 'run');
assert.strictEqual(form.samples, 2);
assert(Math.abs(form.cadence.avg - 171) < 0.01);
assert(Math.abs(form.stride_length.avg - 1.31) < 0.001, 'stride mm -> m');
assert.strictEqual(form.ground_contact.reference.ref, 'Moore 2016');

// 8. Efficiency: VO2 at pace matches Daniels, %VO2max and EF are bounded.
const eff = S.runningEfficiency({ ghapMps: 2.5, avgHr: 150, vo2maxEstimate: 50 });
const vMpm = 2.5 * 60;
const expectVo2 = -4.60 + 0.182258 * vMpm + 0.000104 * vMpm * vMpm;
assert(Math.abs(eff.vo2_at_pace_ml_kg_min - expectVo2) < 0.15);
assert(eff.pct_vo2max_used > 30 && eff.pct_vo2max_used < 105);
assert(eff.efficiency_factor > 50 && eff.efficiency_factor < 200);
assert.strictEqual(eff.refs.efficiency_factor.class, 'convention');

console.log('ALL SCIENCE PROVENANCE TESTS PASSED!');
