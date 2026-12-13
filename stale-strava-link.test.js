/**
 * The workout index is rebuilt on top of the previous one, so a
 * `sources.strava.id` written before the user deleted the run in Strava
 * survives every rebuild. Run Detail then renders an Activity badge that opens
 * a dead activity. A rebuild must drop the link (and hand the summary back to
 * the band), and must remove entries that only ever came from Strava.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const test = require('node:test');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hua-stale-strava-'));
for (const d of ['', 'derived', 'derived/workouts', 'meta']) {
  fs.mkdirSync(path.join(TMP, d), { recursive: true });
}
process.env.DATA_DIR = TMP;
process.env.DATA_KEY = '';
process.env.STRAVA_JSON = path.join(TMP, 'strava-data.json');
// Force the JSON snapshot: point the pool at a closed port so the query fails
// fast and strava-store falls through to STRAVA_JSON, whatever `pg` the host
// happens to resolve.
process.env.STRAVA_PG_HOST = '127.0.0.1';
process.env.STRAVA_PG_PORT = '1';

const store = require('./health-store');
const endurance = require('./endurance-store');

const MAC = 'D8:CC:98:E7:18:77';
const START = Math.floor(Date.parse('2026-12-13T10:06:15Z') / 1000);
const ORPHAN_START = Math.floor(Date.parse('2026-12-10T09:00:00Z') / 1000);

function writeStravaJson(activities) {
  const file = process.env.STRAVA_JSON;
  fs.writeFileSync(
    file,
    JSON.stringify({ exported_at: new Date().toISOString(), tables: { activities } })
  );
  // strava-store memoises on mtimeMs; make sure the rewrite is visible.
  const t = Date.now() / 1000 + Math.random();
  fs.utimesSync(file, t, t);
}

function stravaRow(id, startS, name) {
  return {
    id,
    name,
    sport_type: 'Run',
    type: 'Run',
    start_date: new Date(startS * 1000).toISOString(),
    start_date_local: new Date(startS * 1000).toISOString(),
    distance: 3380,
    moving_time: 1531,
    elapsed_time: 1531,
    average_heartrate: 120,
    max_heartrate: 130,
  };
}

test.before(() => {
  store.append('workouts', MAC, [
    {
      number: 5,
      startTime: START,
      endTime: START + 1531,
      type: 1,
      typeName: 'Outdoor run',
      duration: 1531,
      distance: 3380,
      minHeartRate: 103,
      maxHeartRate: 194,
      track: [],
    },
  ]);
});

test.after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('a live Strava activity links onto the band workout', async () => {
  writeStravaJson([stravaRow(21332656473, START, 'Evening Run')]);
  endurance.invalidateRamCache();
  const idx = await endurance.buildWorkoutIndex(MAC);
  const entry = Object.values(idx.workouts).find((w) => w.sources?.band?.number === 5);
  assert.ok(entry, 'band workout indexed');
  assert.strictEqual(entry.sources.strava.id, '21332656473');
  assert.strictEqual(entry.summary.title, 'Evening Run');
  assert.strictEqual(entry.field_provenance.title, 'strava');
});

test('deleting the Strava run drops the stale link and restores band values', async () => {
  writeStravaJson([]);
  endurance.invalidateRamCache();
  const idx = await endurance.buildWorkoutIndex(MAC);
  const entry = Object.values(idx.workouts).find((w) => w.sources?.band?.number === 5);
  assert.ok(entry, 'band workout survives');
  assert.strictEqual(entry.sources.strava, undefined, 'stale strava link removed');
  assert.strictEqual(Object.values(entry.field_provenance).includes('strava'), false);
  // The band pass repopulates what the Strava pass had shadowed.
  assert.strictEqual(entry.summary.title, 'Outdoor run');
  assert.strictEqual(entry.summary.distance_m, 3380);
  assert.strictEqual(entry.summary.moving_s, 1531);
  assert.strictEqual(entry.summary.max_hr_bpm, 194);
});

test('a Strava-only entry disappears once its activity is deleted', async () => {
  writeStravaJson([stravaRow(21399999999, ORPHAN_START, 'Strava only run')]);
  endurance.invalidateRamCache();
  let idx = await endurance.buildWorkoutIndex(MAC);
  const orphan = idx.workouts[`w_${ORPHAN_START}_run`];
  assert.ok(orphan, 'strava-only entry created');
  assert.strictEqual(orphan.sources.strava.id, '21399999999');

  writeStravaJson([]);
  endurance.invalidateRamCache();
  idx = await endurance.buildWorkoutIndex(MAC);
  assert.strictEqual(idx.workouts[`w_${ORPHAN_START}_run`], undefined, 'orphan dropped');
  // The band entry is untouched by the cleanup.
  assert.ok(Object.values(idx.workouts).some((w) => w.sources?.band?.number === 5));
});
