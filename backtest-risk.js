#!/usr/bin/env node
/**
 * Backtest the Risk & Phase engine over the whole reconciled history.
 * Prints phase distribution + per-flag fire counts so dead thresholds and
 * alert-fatigue spikes are caught before any UI exists.
 *
 * Usage: node backtest-risk.js [device]
 */
'use strict';

const endurance = require('./endurance-store');
const risk = require('./risk');

(async () => {
  const device = process.argv[2] || 'default';
  const index = await endurance.buildWorkoutIndex(device);
  const rollup = await endurance.buildDailyRollup(device);
  const profile = endurance.getProfile();
  const anns = endurance.getAnnotations().annotations;

  // Attach per-day run distances + race-effort markers from the canonical index.
  const days = rollup.days.map((d) => {
    const runs = [];
    let race = false;
    for (const id of d.workout_ids || []) {
      const w = index.workouts[id];
      if (!w || w.sport_family !== 'run') continue;
      const km = (w.summary.distance_m || 0) / 1000;
      if (km > 0) runs.push(km * 1000);
      if (anns[id]?.is_race_effort) race = true;
    }
    return { ...d, run_distances_m: runs, is_race_effort: race };
  });

  const goal = profile.goals?.target_race_date
    ? { date: profile.goals.target_race_date }
    : null;

  const phaseCount = {};
  const flagCount = {};
  const levelCount = {};
  const samples = [];

  for (let i = 0; i < days.length; i++) {
    const slice = days.slice(0, i + 1);
    const r = risk.computeRisk(slice, {
      config: {},
      goal,
      lt1_hr_bpm: profile.hr?.lt1_hr_bpm ?? null,
      injury: null,
      soreness: null,
      pain_site: null,
    });
    phaseCount[r.phase] = (phaseCount[r.phase] || 0) + 1;
    levelCount[r.risk_level] = (levelCount[r.risk_level] || 0) + 1;
    for (const f of r.flags) flagCount[f.id] = (flagCount[f.id] || 0) + 1;
    if (i === days.length - 1) samples.push(r);
  }

  const total = days.length;
  console.log(`\nBacktest: ${total} days, device=${device}`);
  console.log('\nPhase distribution:');
  for (const [k, v] of Object.entries(phaseCount).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${k.padEnd(12)} ${String(v).padStart(5)}  ${((v / total) * 100).toFixed(1)}%`);
  }
  console.log('\nRisk level distribution:');
  for (const [k, v] of Object.entries(levelCount).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${k.padEnd(12)} ${String(v).padStart(5)}  ${((v / total) * 100).toFixed(1)}%`);
  }
  console.log('\nFlag fire counts:');
  const known = ['long_run_spike', 'ctl_ramp', 'deep_fatigue', 'monotony_strain', 'sleep_debt',
    'short_sleep', 'rhr_elevated', 'hrv_suppressed', 'pain_report', 'active_injury',
    'no_easy_day', 'return_from_layoff'];
  for (const id of known) {
    const v = flagCount[id] || 0;
    const share = (v / total) * 100;
    const verdict = v === 0 ? 'DEAD' : share > 40 ? 'ALERT-FATIGUE' : 'ok';
    console.log(`  ${id.padEnd(20)} ${String(v).padStart(5)}  ${share.toFixed(1).padStart(5)}%  ${verdict}`);
  }
  console.log('\nLatest:', JSON.stringify(samples[samples.length - 1] || {}, null, 2));
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
