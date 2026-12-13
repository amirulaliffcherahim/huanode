process.env.DATA_DIR =
  process.env.DATA_DIR || require('path').join(__dirname, '.tmp-test-store');
const fs = require('fs');
const assert = require('assert');
const test = require('node:test');
const { after } = require('node:test');

const store = require('./health-store');

const DEV = 'STORE-TEST';

test('compaction keeps the richest copy of each workout', () => {
  const base = { number: 41, startTime: 1796000000, endTime: 1796001800, type: 1 };
  store.append('workouts', DEV, [
    { ...base, duration: 1800, distance: 5000, track: [] },
    {
      ...base,
      duration: 1800,
      distance: 5000,
      track: [{ hr: 120 }, { hr: 130 }],
    },
    {
      ...base,
      duration: 1800,
      distance: 5000,
      track: [{ hr: 120 }, { hr: 130 }, { hr: 140 }],
      zoneSeconds: [10, 20, 30, 40, 50],
      zoneBounds: [120, 130, 140, 150, 160, 170],
    },
    // A different workout must survive on its own key.
    { ...base, number: 42, startTime: 1796100000, track: [] },
  ]);
  const out = store.compactWorkouts(DEV);
  assert.strictEqual(out.kept, 2);
  assert.strictEqual(out.before_rows, 4);
  const rows = store.readAll('workouts', DEV);
  assert.strictEqual(rows.length, 2);
  const w41 = rows.find((r) => r.number === 41);
  assert.strictEqual(w41.track.length, 3);
  assert.strictEqual(w41.zoneSeconds.length, 5);
  // The summary endpoint never ships track points.
  const res = store.handleWorkoutsGet(new URLSearchParams({ device: DEV }));
  assert.strictEqual(res.workouts.length, 2);
  assert.ok(res.workouts.every((w) => w.track === undefined));
});

test('posting the same workout twice keeps one row', () => {
  const dev = 'INGEST-TEST';
  const workout = {
    number: 7,
    startTime: 1797156375,
    endTime: 1797157906,
    type: 1,
    duration: 1531,
    distance: 3380,
    avgHeartRate: 150,
    track: [{ hr: 140 }, { hr: 150 }],
  };
  const file = require('path').join(store.DATA_DIR, 'workouts-INGEST-TEST.jsonl');
  store.handleWorkouts({ device: dev, workouts: [workout] });
  store.handleWorkouts({ device: dev, workouts: [workout] });
  const lines = fs.readFileSync(file, 'utf8').split(String.fromCharCode(10)).filter(Boolean);
  assert.strictEqual(lines.length, 1, 'identical re-upload must not append');
  // A richer copy replaces the stored row instead of adding a second one.
  store.handleWorkouts({
    device: dev,
    workouts: [{ ...workout, track: [{ hr: 140 }, { hr: 150 }, { hr: 160 }] }],
  });
  const after = fs.readFileSync(file, 'utf8').split(String.fromCharCode(10)).filter(Boolean);
  assert.strictEqual(after.length, 1, 'upgrade must replace, not append');
  assert.strictEqual(store.readAll('workouts', dev)[0].track.length, 3);
});

test('negative limits are clamped instead of dropping rows', () => {
  const dev = 'LIMIT-TEST';
  const now = Math.floor(Date.now() / 1000);
  store.append('samples', dev, [
    { ts: now - 30, hr: 60 },
    { ts: now - 20, hr: 61 },
    { ts: now - 10, hr: 62 },
  ]);
  const clamped = store.handleSamplesGet(
    new URLSearchParams({ device: dev, limit: '-1' }),
  );
  assert.strictEqual(clamped.samples.length, 1, 'negative limit clamps to 1');
  const three = store.handleSamplesGet(
    new URLSearchParams({ device: dev, limit: '3' }),
  );
  assert.strictEqual(three.samples.length, 3);
});

test('non-array workouts fail with a clear message', () => {
  assert.throws(
    () => store.handleWorkouts({ device: 'X', workouts: { number: 1 } }),
    /workouts must be an array/,
  );
});

after(() => {
  try {
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  } catch (_) {}
});
