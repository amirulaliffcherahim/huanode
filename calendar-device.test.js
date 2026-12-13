process.env.DATA_DIR =
  process.env.DATA_DIR || require('path').join(__dirname, '.tmp-test-calendar');
const fs = require('fs');
const assert = require('assert');
const test = require('node:test');

const store = require('./health-store');
const endurance = require('./endurance-store');
const ai = require('./ai-planner');

const MAC = 'D8:CC:98:E7:18:77';

test('device=default resolves to the only workout bucket', async () => {
  store.append('workouts', MAC, [
    {
      number: 7,
      startTime: 1796256000, // 2026-12-03T00:00:00Z
      endTime: 1796258400,
      type: 1,
      typeName: 'Outdoor run',
      duration: 2400,
      distance: 5000,
      track: [],
    },
  ]);
  const byMac = await endurance.buildWorkoutIndex(MAC);
  const byDefault = await endurance.buildWorkoutIndex('default');
  assert.ok(Object.keys(byMac.workouts).length >= 1, 'MAC bucket has the run');
  assert.deepStrictEqual(
    Object.keys(byDefault.workouts).sort(),
    Object.keys(byMac.workouts).sort(),
  );
});

test('resolveDevice never guesses when several buckets exist', () => {
  store.append('samples', 'A:1', [{ ts: 1, steps: 1 }]);
  store.append('samples', 'B:2', [{ ts: 2, steps: 2 }]);
  assert.strictEqual(store.resolveDevice('samples', 'missing'), 'missing');
  assert.strictEqual(store.resolveDevice('samples', 'A:1'), 'A:1');
});

test('session done persists session_id and is exported to the calendar route', () => {
  // The /api/calendar route calls these; a missing export 500s the calendar.
  assert.strictEqual(typeof ai.sessionDoneRows, 'function');
  assert.strictEqual(typeof ai.setSessionDone, 'function');
  const sid = '2026-12-14-morning-run-1';
  assert.strictEqual(
    ai.setSessionDone('CAL-TEST', { session_id: sid, date: '2026-12-14', title: 'Easy run', done: true })
      .ok,
    true,
  );
  const rows = ai.sessionDoneRows('CAL-TEST');
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].session_id, sid);
  try {
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  } catch (_) {}
});
