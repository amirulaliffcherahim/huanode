/**
 * Band -> FIT fallback test.
 *
 * A band track from the 2C blob carries ts/lat/lon only. The .fit builder must
 * fill per-record heart rate from the band's own minute samples (not stamp the
 * session average on every record) and derive speed from the distance delta.
 *
 * Runs offline: scratch DATA_DIR, Strava pointed at an empty JSON snapshot.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'huaband-fit-'));
process.env.DATA_DIR = TMP;
process.env.STRAVA_JSON = path.join(TMP, 'strava.json');
process.env.STORAGE_KEY = process.env.STORAGE_KEY || '';
fs.writeFileSync(process.env.STRAVA_JSON, JSON.stringify({ tables: { activities: [] } }));

const hs = require('./health-store');
const pusher = require('./strava-pusher');

const DEVICE = 'AA:BB:CC:DD:EE:02';
const T0 = 1796724603;

(async () => {
  // 600 s of 1 Hz GPS at ~2 m/s, no HR / no speed, like the Dec 8 payload.
  const track = [];
  for (let i = 0; i < 600; i++) {
    track.push({ ts: T0 + i, lat: 3.1247 + i * 0.000018, lon: 101.7761 + i * 0.000002 });
  }
  hs.handleWorkouts({
    device: DEVICE,
    workouts: [
      {
        number: 2,
        startTime: T0,
        endTime: T0 + 600,
        type: 1,
        duration: 600,
        distance: 1200,
        calories: 80,
        stepCount: 900,
        avgHeartRate: 102, // legacy shape: this is the MIN HR, not an average
        maxHeartRate: 190,
        track,
      },
    ],
  });

  // One HR reading per minute, rising 140 -> 150.
  const samples = [];
  for (let m = 0; m <= 10; m++) samples.push({ ts: T0 + m * 60, hr: 140 + m });
  hs.handleSamples({ device: DEVICE, samples });

  const { fitArgs } = await pusher.buildWorkoutFitPayload(`w_${T0}_run`, DEVICE);
  const hrs = fitArgs.records.map((r) => r.hr);

  assert.strictEqual(fitArgs.records.length, 600, 'one record per GPS point');
  assert(hrs.every((h) => h != null), 'every record gets HR from the minute samples');
  assert(new Set(hrs).size > 1, 'HR varies instead of one flat session average');
  assert(hrs[0] < hrs[hrs.length - 1], `HR rises across the run: ${hrs[0]} -> ${hrs[hrs.length - 1]}`);
  assert(hrs[0] >= 139 && hrs[0] <= 141, `first record uses the first sample (${hrs[0]})`);

  const speeds = fitArgs.records.slice(1).map((r) => r.speedMps).filter((v) => v != null);
  assert(speeds.length > 500, 'speed derived for nearly every record');
  assert(
    speeds.every((v) => v > 1.5 && v < 2.5),
    `derived speed stays near 2 m/s (min ${Math.min(...speeds)}, max ${Math.max(...speeds)})`
  );

  const dist = fitArgs.records[599].distM;
  assert(dist > 900 && dist < 1500, `cumulative distance plausible (${Math.round(dist)} m)`);

  assert.strictEqual(Math.round(fitArgs.maxHr), 150, 'session max HR derived from the uploaded series');
  const avg = fitArgs.avgHr;
  assert(avg != null && avg > 140 && avg < 150, `session avg HR derived from the series (${avg})`);

  // The legacy avgHeartRate (102 = min) must never leak in as an average.
  assert.notStrictEqual(Math.round(avg), 102);

  console.log('ALL BAND -> FIT FALLBACK TESTS PASSED!');
  fs.rmSync(TMP, { recursive: true, force: true });
})().catch((e) => {
  console.error('FAILED:', e.message);
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(1);
});
