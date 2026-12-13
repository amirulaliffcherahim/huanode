process.env.DATA_DIR =
  process.env.DATA_DIR || require('path').join(__dirname, '.tmp-test-calendar');
const fs = require('fs');
const assert = require('assert');
const test = require('node:test');
const { after } = require('node:test');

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
});

test('calendar reads agree for device=default and the MAC bucket', () => {
  // Same resolution the /api/calendar + /api/planner routes use.
  const read = (raw) => {
    const dev = store.resolveDevice('workouts', raw || 'default');
    return {
      dev,
      marks: store.dedupeBy(store.readAll('calendar_marks', dev), (m) => m.date),
      sessions: ai.sessionsInRange(dev, '2026-12-01', '2026-12-31'),
      done: ai.sessionDoneRows(dev).filter((r) => r.done),
    };
  };
  store.append('workouts', MAC, [{ number: 8, startTime: 1796342000, type: 1, duration: 1800, distance: 4000, track: [] }]);
  store.append('calendar_marks', MAC, [{ date: '2026-12-04', ran: true }]);
  ai.setSessionDone(MAC, {
    session_id: '2026-12-15-morning-run-1',
    date: '2026-12-15',
    title: 'Easy run',
    done: true,
  });
  const viaDefault = read('default');
  const viaMac = read(MAC);
  // Bucket ids may differ in form (file names are sanitised) but must read the
  // same rows.
  assert.deepStrictEqual(viaDefault.marks, viaMac.marks);
  assert.deepStrictEqual(viaDefault.sessions, viaMac.sessions);
  assert.deepStrictEqual(viaDefault.done, viaMac.done);
  assert.strictEqual(viaDefault.marks.length, 1);
  assert.strictEqual(viaDefault.done.length, 1);
});

after(() => {
  try {
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  } catch (_) {}
});
