'use strict';

/**
 * Suite 1 — Adversarial Math, Science & FIT 2.0 Fuzzer.
 * Asserts 0 uncaught exceptions, 0 NaN/Infinity in outputs, and valid FIT CRC-16
 * across degenerate GPS, zero-variance, 14-hour ultra, null-sleep, and 100% cad-lock fixtures.
 */
const assert = require('assert');
const S = require('./science');
const F = require('./fit-encoder');

function assertNoNaN(obj, label) {
  const txt = JSON.stringify(obj);
  assert(!txt.includes('NaN') && !txt.includes('Infinity'), `${label} produced NaN/Infinity: ${txt.slice(0, 180)}`);
}

console.log('Running Suite 1 — Adversarial Math & FIT Fuzzer...');

// 1. Null Island (0,0) + 100km single-second teleport + reversed timestamps (dt <= 0)
{
  const timeS = [0, 1, 2, 2, 1, 4, 5, 6, 7, 8, 9, 10];
  const distM = [0, 3, 6, 6, 6, 100000, 100003, 100006, 100009, 100012, 100015, 100018];
  const efforts = S.scanBestEfforts(timeS, distM, { vdot: 31 });
  assertNoNaN(efforts, 'teleport bestEfforts');
  assert.strictEqual(efforts.length, 0, '100km teleport must NOT produce bogus 400m/1k PR');
}

// 2. Zero-variance streams (flat HR 150, flat elevation, identical daily TRIMP -> sigma = 0)
{
  const elev = S.computeElevation(new Array(200).fill(50), 3.0);
  assert.strictEqual(elev.elev_gain_m, 0);
  const flatDays = Array.from({ length: 14 }, (_, i) => ({
    date: `2026-12-${String(i + 1).padStart(2, '0')}`,
    run_load: 40,
    total_load: 40,
  }));
  const pmc = S.computePmcSeries(flatDays);
  assertNoNaN(pmc, 'zero-variance PMC');
  assert.strictEqual(pmc[6].monotony_7d, 5.0);
}

// 3. 100% cadence-locked run (HR == cadence every second)
{
  const timeS = Array.from({ length: 120 }, (_, i) => i);
  const hr = new Array(120).fill(172);
  const cad = new Array(120).fill(86); // half-cadence -> 172 spm
  const cl = S.detectCadenceLock(timeS, hr, cad);
  assert(cl.cadence_lock_pct >= 95, `expected ~100% cad-lock, got ${cl.cadence_lock_pct}`);
  assertNoNaN(cl, '100% cad-lock');
}

// 4. 0m treadmill run & 15s accidental start/stop -> FIT 2.0 valid CRC
{
  for (const w of [
    { startUnixS: 1796551200, elapsedS: 1800, movingS: 1800, distanceM: 0, sportFamily: 'treadmill', records: [] },
    { startUnixS: 1796551200, elapsedS: 15, movingS: 15, distanceM: 20, sportFamily: 'run', records: [] },
  ]) {
    const fit = F.encodeWorkoutFit(w);
    const dataSize = fit.readUInt32LE(4);
    assert.strictEqual(fit.readUInt16LE(12), F.fitCrc16(fit, 0, 12));
    assert.strictEqual(fit.readUInt16LE(fit.length - 2), F.fitCrc16(fit, 14, 14 + dataSize));
  }
}

// 5. 14-hour ultra (50,400 1Hz points) -> FIT 2.0 & Best Efforts speed/CRC check
{
  const N = 50400; // 14 hours @ 1Hz
  const timeS = new Array(N);
  const distM = new Array(N);
  for (let i = 0; i < N; i++) {
    timeS[i] = i;
    distM[i] = i * 2.1; // ~105.8 km
  }
  const t0 = Date.now();
  const eff = S.scanBestEfforts(timeS, distM, { vdot: 35 });
  const elapsedMs = Date.now() - t0;
  assert(eff.some((e) => e.label === '42.2k'), '14h ultra should detect 42.2k effort');
  assertNoNaN(eff, '14h ultra efforts');
  assert(elapsedMs < 2000, `14h ultra scan too slow: ${elapsedMs}ms`);

  const fit = F.encodeWorkoutFit({
    startUnixS: 1796551200,
    elapsedS: N,
    movingS: N,
    distanceM: Math.round(N * 2.1),
    sportFamily: 'run',
    records: Array.from({ length: 200 }, (_, i) => ({
      unixS: 1796551200 + i * 250,
      lat: 3.14 + i * 0.001,
      lon: 101.76 + i * 0.001,
      altM: 50 + (i % 20),
      distM: i * 525,
      speedMps: 2.1,
      hr: 145,
      cadenceSpm: 168,
    })),
  });
  assert.strictEqual(fit.readUInt16LE(fit.length - 2), F.fitCrc16(fit, 14, fit.length - 2));
  console.log(`  OK: 14h ultra (50,400 pts) scanned in ${elapsedMs}ms + FIT valid (${fit.length} B)`);
}

// 6. 14 consecutive null sleep nights & empty HRV -> Readiness degrades cleanly with 0 NaN
{
  assert.strictEqual(S.sleepRegularityIndex(new Array(14).fill(null)), null);
  assert.strictEqual(S.nocturnalRhr([]), null);
  const hrv = S.plewsHrvStatus([]);
  assert.strictEqual(hrv.ln_rmssd, null);
  const rdy = S.computeReadiness({
    rhr: null, rhrMean60: null, rhrSd60: null,
    tstMin: null, sri14d: null, tsb: null, monotony7d: null, monotonyFlag: false,
  });
  assertNoNaN(rdy, 'all-null readiness');
  assert.strictEqual(rdy.readiness.score, null);
  assert.strictEqual(rdy.readiness.confidence, 'none');
  assert(['no_data', 'load_only'].includes(rdy.readiness.band));
}

console.log('ALL SUITE 1 ADVERSARIAL FUZZ TESTS PASSED!');
