/**
 * Sync -> .fit -> upload -> delete queue.
 *
 * Everything is injected: no browser, no Strava, no network. The staged file is
 * real (a temp dir) so the cleanup assertions are genuine.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'huaband-fitq-'));
process.env.DATA_DIR = TMP;
process.env.STRAVA_FIT_DIR = path.join(TMP, 'stage');
process.env.STRAVA_FIT_MIN_GAP_S = '0';
process.env.STRAVA_FIT_MAX_ATTEMPTS = '2';

const q = require('./fit-upload-queue');

const FIT = Buffer.from('.FIT fake payload');
const newQueue = () => {
  q.reset();
  q.enqueue([{ startTime: 1796724602, trackLen: 2594 }], 'DEV1', { maxAgeDays: 0 });
};

(async () => {
  // 1. Disabled by default: nothing queues.
  delete process.env.STRAVA_FIT_UPLOAD;
  q.reset();
  assert.strictEqual(q.enqueue([{ startTime: 1796724602, trackLen: 10 }]).queued, 0);

  process.env.STRAVA_FIT_UPLOAD = '1';

  // 2. Trackless (indoor) runs still queue; stale rows do not.
  q.reset();
  assert.strictEqual(q.enqueue([{ startTime: 1796724602, trackLen: 0 }]).queued, 1);
  const oldStart = Math.floor(Date.now() / 1000) - 30 * 86400;
  assert.strictEqual(
    q.enqueue([{ startTime: oldStart, trackLen: 10 }], 'DEV1', { maxAgeDays: 7 }).queued,
    0,
    'older than the age gate'
  );
  assert.strictEqual(
    q.enqueue([{ startTime: oldStart, trackLen: 10 }], 'DEV1', { maxAgeDays: 0 }).queued,
    1,
    'maxAgeDays 0 disables the gate (manual enqueue)'
  );
  q.reset();

  // 3. Saved: file staged, uploaded, removed, logged with activity id.
  newQueue();
  let seenFile = null;
  let res = await q.drain({
    buildFit: async () => FIT,
    runFile: async (file) => {
      seenFile = file;
      assert(fs.existsSync(file), 'staged file exists during upload');
      return { code: 0, json: { ok: true, activityId: '21294076973' } };
    },
  });
  assert.strictEqual(res.outcome, 'saved');
  assert.strictEqual(res.activityId, '21294076973');
  assert.strictEqual(fs.existsSync(seenFile), false, 'staged file deleted after save');
  assert.strictEqual(q.snapshot().queued.length, 0);

  // 4. Duplicate is a terminal success-ish outcome: file removed, no retry.
  newQueue();
  res = await q.drain({
    buildFit: async () => FIT,
    runFile: async () => ({ code: 3, json: { state: 'duplicate', reason: 'duplicate' } }),
  });
  assert.strictEqual(res.outcome, 'duplicate');
  assert.strictEqual(q.snapshot().queued.length, 0);
  assert.deepStrictEqual(fs.readdirSync(process.env.STRAVA_FIT_DIR), [], 'no .fit left behind');

  // 5. Login required: file removed, queue cleared, alert sent once.
  newQueue();
  const alerts = [];
  res = await q.drain({
    buildFit: async () => FIT,
    runFile: async () => ({ code: 2, json: { state: 'login_required' } }),
    alert: async (t) => alerts.push(t),
  });
  assert.strictEqual(res.outcome, 'login_required');
  assert.strictEqual(alerts.length, 1);
  assert(/session expired/i.test(alerts[0]));
  assert(alerts[0].includes('/api/strava/session'), 'tells you how to refresh the cookie');
  assert.deepStrictEqual(fs.readdirSync(process.env.STRAVA_FIT_DIR), []);
  assert.strictEqual(q.snapshot().queued.length, 0, 'does not spin on a dead session');

  // 6. Errors retry, then give up and delete (max attempts = 2).
  newQueue();
  let runs = 0;
  res = await q.drain({
    buildFit: async () => FIT,
    runFile: async () => {
      runs++;
      return { code: 5, json: { reason: 'error: boom' } };
    },
  });
  assert.strictEqual(runs, 2, 'retried up to the cap');
  assert.strictEqual(res.outcome, 'error');
  assert.strictEqual(q.snapshot().queued.length, 0, 'dropped after the cap');
  assert.deepStrictEqual(fs.readdirSync(process.env.STRAVA_FIT_DIR), [], 'file removed');

  // 7. A failing build never leaves a file and never blocks the queue.
  newQueue();
  res = await q.drain({
    buildFit: async () => {
      throw new Error('encoder exploded');
    },
    runFile: async () => {
      throw new Error('should not run');
    },
  });
  assert.strictEqual(res.outcome, 'error');

  // 8. Serial: a second drain while one is running is a no-op.
  newQueue();
  const slow = q.drain({
    buildFit: async () => FIT,
    runFile: () => new Promise((r) => setTimeout(() => r({ code: 0, json: { activityId: '1' } }), 120)),
  });
  const second = await q.drain({ buildFit: async () => FIT, runFile: async () => ({ code: 0, json: {} }) });
  assert.strictEqual(second, null, 'concurrent drain returns immediately');
  await slow;

  console.log('ALL FIT QUEUE TESTS PASSED!');
  fs.rmSync(TMP, { recursive: true, force: true });
})().catch((e) => {
  console.error('FAILED:', e.message);
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(1);
});
