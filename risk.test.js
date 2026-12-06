'use strict';

const assert = require('assert');
const risk = require('./risk');

let n = 0;
const test = (name, fn) => {
  fn();
  n++;
  console.log('  OK:', name);
};

function day(date, runKm, opts = {}) {
  const ctl = opts.ctl ?? 20;
  const atl = opts.atl ?? 20;
  return {
    date,
    run_distances_m: runKm ? [runKm * 1000] : [],
    is_race_effort: Boolean(opts.race),
    activity: { run_distance_m: (runKm || 0) * 1000, steps: 1000 },
    load: {
      total_load: opts.load ?? (runKm || 0) * 12,
      seiler_zones_s: opts.zones || { z1_easy: 0, z2_moderate: 0, z3_hard: 0 },
    },
    pmc: {
      run_ctl: ctl,
      run_atl: atl,
      run_tsb: ctl - atl,
      monotony_7d: opts.monotony ?? 1.1,
    },
    recovery: {
      nocturnal_rhr_bpm: opts.rhr ?? null,
      rhr_60d_mean: opts.rhrMean ?? null,
      rhr_60d_sd: 2,
      sleep: opts.tst != null ? { tst_min: opts.tst } : null,
      hrv: { ln_rmssd_7d: null, swc_status: opts.hrvStatus ?? null },
    },
  };
}

console.log('Running risk.test.js...');

test('safe max run = 1.10 × preceding-30d max, excluding today', () => {
  const days = [day('2026-01-01', 10), day('2026-01-02', 4)];
  const r = risk.computeRisk(days);
  assert.strictEqual(r.safe_max_km_today, 11);
  assert.strictEqual(r.inputs.last_30d_max_run_km, 10);
});

test('long-run spike fires red at >30% and decays to amber after 3 days', () => {
  const base = [day('2026-02-01', 10), day('2026-02-02', 3), day('2026-02-03', 14)];
  const fresh = risk.computeRisk(base);
  const spike = fresh.flags.find((f) => f.id === 'long_run_spike');
  assert(spike, 'spike flagged');
  assert.strictEqual(spike.grade, 'red', `expected red, got ${spike && spike.grade}`);
  const later = risk.computeRisk([...base, day('2026-02-04', 0), day('2026-02-05', 0), day('2026-02-06', 0)]);
  const decayed = later.flags.find((f) => f.id === 'long_run_spike');
  assert(decayed, 'spike still active inside TTL');
  assert.strictEqual(decayed.grade, 'amber');
});

test('spike flag clears after TTL and ignores runs under the 5 km floor', () => {
  const days = [day('2026-03-01', 10), day('2026-03-02', 14)];
  for (let i = 0; i < 6; i++) days.push(day(`2026-03-0${3 + i}`, 0));
  const r = risk.computeRisk(days);
  assert(!r.flags.some((f) => f.id === 'long_run_spike'), 'expired');

  const tiny = [day('2026-04-01', 3), day('2026-04-02', 4.5)];
  const t = risk.computeRisk(tiny);
  assert(!t.flags.some((f) => f.id === 'long_run_spike'), 'under floor');
});

test('TSB thresholds are CTL-relative (not TSS constants)', () => {
  const lowCtl = [day('2026-05-01', 5, { ctl: 16, atl: 30 }), day('2026-05-02', 5, { ctl: 16, atl: 30 })];
  const r1 = risk.computeRisk(lowCtl);
  assert(r1.inputs.ctl === 16);
  assert(r1.inputs.tsb === -14);
  const spikeCtl = [day('2026-05-03', 5, { ctl: 80, atl: 110 })];
  const r2 = risk.computeRisk(spikeCtl);
  assert.strictEqual(r2.inputs.tsb, -30);
  // same absolute TSB, different severity by CTL fraction
  assert(r1.flags.some((f) => f.id === 'deep_fatigue'));
});

test('phase precedence: race week beats build; taper exposes compliance status', () => {
  const build = [day('2026-06-01', 8, { ctl: 10 }), day('2026-06-02', 8, { ctl: 12 }), day('2026-06-03', 8, { ctl: 14 })];
  assert.strictEqual(risk.computeRisk(build).phase, 'build');

  const raceWeek = risk.computeRisk(build, { goal: { date: '2026-06-06' } });
  assert.strictEqual(raceWeek.phase, 'race_week');

  const taperDays = build.concat([day('2026-06-08', 4, { ctl: 14 }), day('2026-06-09', 4, { ctl: 14 })]);
  const taper = risk.computeRisk(taperDays, { goal: { date: '2026-06-20' } });
  assert.strictEqual(taper.phase, 'taper');
  assert(taper.taper, 'taper compliance present');
  assert(['on_track', 'under_tapered', 'over_tapered', 'unknown'].includes(taper.taper.status));
});

test('post-race window forces recovery phase', () => {
  const days = [day('2026-07-01', 8, { race: true }), day('2026-07-02', 0), day('2026-07-03', 0)];
  assert.strictEqual(risk.computeRisk(days).phase, 'recovery');
});

test('self-reported focal pain outranks soreness and never fabricates a score', () => {
  const days = [day('2026-08-01', 6)];
  const pain = risk.computeRisk(days, { pain_site: 'achilles', soreness: 4 });
  assert(pain.flags.some((f) => f.id === 'pain_report'));
  assert(!('injury_probability' in pain), 'no fabricated probability');
  assert(['green', 'amber', 'red'].includes(pain.risk_level));
});

test('monotony flag needs a genuine 7d load spike, not a fixed 5000 strain', () => {
  const ramp = [];
  for (let i = 0; i < 21; i++) ramp.push(day(`2026-08-${String(i + 1).padStart(2, '0')}`, 2, { load: 10, ctl: 20 }));
  const week = [];
  for (let i = 0; i < 7; i++) week.push(day(`2026-09-0${i + 1}`, 8, { load: 60, monotony: 2.4, ctl: 20 }));
  const r = risk.computeRisk([...ramp, ...week]);
  assert(r.flags.some((f) => f.id === 'monotony_strain'));
  const flat = [...ramp, ...week.map((d) => ({ ...d, pmc: { ...d.pmc, monotony_7d: 1.1 }, load: { ...d.load, total_load: 20 } }))];
  assert(!risk.computeRisk(flat).flags.some((f) => f.id === 'monotony_strain'));
});

console.log(`ALL ${n} RISK TESTS PASSED!`);
