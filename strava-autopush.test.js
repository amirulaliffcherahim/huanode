/**
 * Dry-run tests for the Strava auto-push trigger and write-time workout dedupe.
 *
 * Everything here runs offline: no Strava HTTP, no PostgreSQL. The store is
 * pointed at a scratch DATA_DIR so real band data is never touched.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Isolate the store BEFORE requiring it (DATA_DIR is read at module load).
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'huaband-autopush-'));
process.env.DATA_DIR = TMP;
process.env.STORAGE_KEY = process.env.STORAGE_KEY || '';

const store = require('./health-store');
const pusher = require('./strava-pusher');

const DEVICE = 'AA:BB:CC:DD:EE:01';
const DAY = 86400;
const nowS = Math.floor(Date.now() / 1000);

// Each test gets its own device: endurance-store memoises the workout index per
// device for a few seconds, so reusing one device would read a stale index.
let devSeq = 0;
const freshDevice = () => `AA:BB:CC:DD:EE:${String(++devSeq).padStart(2, '0')}`;

let n = 0;
const test = async (name, fn) => {
  await fn();
  n++;
  console.log('  OK:', name);
};

const workout = (number, startTime, trackPoints = 0) => ({
  number,
  startTime,
  endTime: startTime + 1800,
  type: 1,
  duration: 1800,
  distance: 5000,
  calories: 300,
  avgHeartRate: 140,
  maxHeartRate: 165,
  minHeartRate: 90,
  track: Array.from({ length: trackPoints }, (_, i) => ({
    ts: startTime + i,
    lat: 3.1 + i * 1e-5,
    lon: 101.6 + i * 1e-5,
  })),
});

function clearData() {
  for (const f of fs.readdirSync(TMP)) fs.rmSync(path.join(TMP, f), { recursive: true, force: true });
}

(async () => {
  console.log('dedupe on write');

  await test('duplicate append is skipped, track upgrade is stored', async () => {
    clearData();
    const DEVICE = freshDevice();
    const start = nowS - 3600;

    const first = store.handleWorkouts({ device: DEVICE, workouts: [workout(7, start, 0)] });
    assert.strictEqual(first.inserted, 1, 'first write stores the summary');
    assert.strictEqual(first.accepted.length, 1);

    const again = store.handleWorkouts({ device: DEVICE, workouts: [workout(7, start, 0)] });
    assert.strictEqual(again.inserted, 0, 'identical re-sync is skipped');
    assert.strictEqual(again.skipped, 1);
    assert.deepStrictEqual(again.accepted, []);

    const upgrade = store.handleWorkouts({ device: DEVICE, workouts: [workout(7, start, 120)] });
    assert.strictEqual(upgrade.inserted, 1, 'trackless summary later gains its GPS track');
    assert.strictEqual(upgrade.accepted[0].trackLen, 120);

    const afterUpgrade = store.handleWorkouts({ device: DEVICE, workouts: [workout(7, start, 120)] });
    assert.strictEqual(afterUpgrade.inserted, 0, 'same track length is not stored twice');

    const rows = store.readAll('workouts', DEVICE);
    assert.strictEqual(rows.length, 1, 'compaction keeps only the richest copy');
    assert.strictEqual(rows[0].track.length, 120);
  });

  await test('a reused workout number with a new start time is a new workout', async () => {
    clearData();
    const DEVICE = freshDevice();
    const a = store.handleWorkouts({ device: DEVICE, workouts: [workout(1, nowS - 7200, 10)] });
    const b = store.handleWorkouts({ device: DEVICE, workouts: [workout(1, nowS - 3600, 10)] });
    assert.strictEqual(a.inserted, 1);
    assert.strictEqual(b.inserted, 1, 'band reuses workout numbers after a reset');
    assert.strictEqual(store.readAll('workouts', DEVICE).length, 2);
  });

  await test('readWorkoutByNumber returns the tracked row, not the blank summary', async () => {
    clearData();
    const DEVICE = freshDevice();
    const start = nowS - 5400;
    // Old archive shape: trackless summary first, then tracked re-uploads.
    store.append('workouts', DEVICE, [workout(9, start, 0)]);
    store.append('workouts', DEVICE, [workout(9, start, 120)]);
    store.append('workouts', DEVICE, [workout(9, start, 2594)]);

    const got = store.readWorkoutByNumber(DEVICE, 9);
    assert.strictEqual(got.track.length, 2594, 'the row carrying GPS wins');
    assert.strictEqual(store.readWorkoutByNumber(DEVICE, 12345), null);
  });

  console.log('auto-push gate');

  await test('flag off (default) enqueues nothing', async () => {
    delete process.env.STRAVA_AUTO_PUSH;
    pusher._resetAutoPush();
    assert.strictEqual(pusher.autoPushEnabled(), false);
    const r = await pusher.enqueueAutoPush(
      [{ number: 7, startTime: nowS - 600, trackLen: 100 }],
      DEVICE
    );
    assert.deepStrictEqual(r, { enabled: false, queued: 0 });
  });

  await test('max age defaults to 7 days and is overridable', async () => {
    delete process.env.STRAVA_AUTO_PUSH_MAX_AGE_DAYS;
    assert.strictEqual(pusher.autoPushMaxAgeDays(), 7);
    process.env.STRAVA_AUTO_PUSH_MAX_AGE_DAYS = '3';
    assert.strictEqual(pusher.autoPushMaxAgeDays(), 3);
    process.env.STRAVA_AUTO_PUSH_MAX_AGE_DAYS = 'nonsense';
    assert.strictEqual(pusher.autoPushMaxAgeDays(), 7, 'garbage falls back to the safe default');
    delete process.env.STRAVA_AUTO_PUSH_MAX_AGE_DAYS;
  });

  await test('old workout beyond max age is skipped', async () => {
    clearData();
    const DEVICE = freshDevice();
    process.env.STRAVA_AUTO_PUSH = '1';
    pusher._resetAutoPush();

    const oldStart = nowS - 9 * DAY;
    store.handleWorkouts({ device: DEVICE, workouts: [workout(3, oldStart, 50)] });

    const r = await pusher.enqueueAutoPush(
      [{ number: 3, startTime: oldStart, trackLen: 50 }],
      DEVICE
    );
    assert.strictEqual(r.enabled, true);
    assert.strictEqual(r.queued, 0, '9-day-old run is not backfilled');
    delete process.env.STRAVA_AUTO_PUSH;
  });

  await test('trackless or unknown workouts are skipped', async () => {
    clearData();
    const DEVICE = freshDevice();
    process.env.STRAVA_AUTO_PUSH = '1';
    pusher._resetAutoPush();

    const recent = nowS - 1800;
    store.handleWorkouts({ device: DEVICE, workouts: [workout(4, recent, 0)] });

    const noTrack = await pusher.enqueueAutoPush(
      [{ number: 4, startTime: recent, trackLen: 0 }],
      DEVICE
    );
    assert.strictEqual(noTrack.queued, 0, 'no GPS track, nothing to upload');

    const unknown = await pusher.enqueueAutoPush(
      [{ number: 99, startTime: recent, trackLen: 30 }],
      DEVICE
    );
    assert.strictEqual(unknown.queued, 0, 'workout not in the index');
    delete process.env.STRAVA_AUTO_PUSH;
  });

  await test('concurrent enqueues of the same workout collapse to one job', async () => {
    clearData();
    const DEVICE = freshDevice();
    process.env.STRAVA_AUTO_PUSH = '1';
    pusher._resetAutoPush();

    const recent = nowS - 1200;
    store.handleWorkouts({ device: DEVICE, workouts: [workout(5, recent, 40)] });
    const item = { number: 5, startTime: recent, trackLen: 40 };

    // Hold the runner open so the queue cannot drain between the three calls.
    let release;
    const gate = new Promise((r) => { release = r; });
    let started = 0;
    pusher._setPushRunner(async () => {
      started++;
      await gate;
      return { status: 'synced' };
    });

    const [a, b, c] = await Promise.all([
      pusher.enqueueAutoPush([item], DEVICE),
      pusher.enqueueAutoPush([item], DEVICE),
      pusher.enqueueAutoPush([item], DEVICE),
    ]);
    const queuedTotal = a.queued + b.queued + c.queued;
    assert.strictEqual(queuedTotal, 1, `only one job may be queued, got ${queuedTotal}`);

    release();
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(started, 1, 'the push runs exactly once');

    pusher._setPushRunner(null);
    delete process.env.STRAVA_AUTO_PUSH;
  });

  console.log('ledger + oauth');

  await test('duplicate-of-activity is an idempotent pushed state, not a retry error', async () => {
    assert.strictEqual(
      pusher.parseDuplicateActivityId('activity (id: 12345) duplicate of activity 12345'),
      '12345'
    );
    assert.strictEqual(pusher.parseDuplicateActivityId('duplicate of activity 98765432109876'), '98765432109876');
    assert.strictEqual(pusher.parseDuplicateActivityId('some other error'), null);

    // A duplicate resolves to a synced ledger entry carrying the activity id.
    clearData();
    pusher._savePushEntry('w_dup_run', { status: 'synced', strava_activity_id: '12345' });
    assert.strictEqual(pusher._readPushState().pushes['w_dup_run'].strava_activity_id, '12345');
  });

  await test('push ledger is written atomically and meta/ is created', async () => {
    clearData();
    const stateDir = path.join(TMP, 'meta');
    assert.strictEqual(fs.existsSync(stateDir), false, 'meta/ does not exist yet');

    pusher._savePushEntry('w_1_run', { status: 'synced', strava_activity_id: '999' });

    assert.strictEqual(fs.existsSync(stateDir), true, 'meta/ created recursively');
    const raw = fs.readFileSync(path.join(stateDir, 'strava_push_state.json'), 'utf8');
    const parsed = JSON.parse(raw);
    assert.strictEqual(parsed.pushes['w_1_run'].status, 'synced');
    assert.strictEqual(parsed.pushes['w_1_run'].strava_activity_id, '999');

    const leftovers = fs.readdirSync(stateDir).filter((f) => f.endsWith('.tmp'));
    assert.deepStrictEqual(leftovers, [], 'no tmp file left behind');
  });

  await test('external_id is deterministic and Strava-unique', async () => {
    const entry = {
      start_utc: '2026-12-08T10:10:00.000Z',
      sources: { band: { number: 2 } },
    };
    const a = pusher.externalIdFor('w_1796463400_run', entry, 'D8:CC:98:E7:18:77');
    const b = pusher.externalIdFor('w_1796463400_run', entry, 'D8:CC:98:E7:18:77');
    const other = pusher.externalIdFor('w_1796463400_run', entry, 'AA:BB:CC:DD:EE:02');
    assert.strictEqual(a, b, 'same workout yields the same external_id');
    assert.strictEqual(a, 'huaband-d8cc98e71877-2-' + Math.floor(Date.parse(entry.start_utc) / 1000));
    assert.notStrictEqual(a, other, 'different device yields a different external_id');
  });

  await test('authorize URL requests all four scopes with forced consent', async () => {
    const url = pusher.buildAuthorizeUrl('https://example.test/cb');
    assert(url.startsWith('https://www.strava.com/oauth/authorize?'));
    assert(url.includes('approval_prompt=force'));
    assert(url.includes('activity%3Awrite'), 'activity:write is requested');
    assert(url.includes('activity%3Aread_all'));
    assert(url.includes('profile%3Aread_all'));
    assert(url.includes('redirect_uri='));
  });

  await test('scope warnings fire when activity:write is missing', async () => {
    const bad = pusher.scopeWarnings('read,activity:read_all');
    assert(bad.some((w) => w.includes('activity:write')), 'missing write scope is reported');
    const good = pusher.scopeWarnings('read,profile:read_all,activity:read_all,activity:write');
    assert.deepStrictEqual(good, [], 'a full grant produces no warnings');
  });

  console.log(`\nALL ${n} STRAVA AUTO-PUSH TESTS PASSED!`);
  fs.rmSync(TMP, { recursive: true, force: true });
})().catch((e) => {
  console.error('FAILED:', e.message);
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(1);
});
