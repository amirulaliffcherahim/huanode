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

after(() => {
  try {
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  } catch (_) {}
});
