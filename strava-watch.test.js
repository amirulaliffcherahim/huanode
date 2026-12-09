/**
 * Strava watchdog: auth nag + retry reconciliation.
 *
 * Everything is injected (status, push runner, alert sender, state path), so
 * this runs offline and never touches Strava or Telegram.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { runOnce } = require('./strava-watch');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'huaband-watch-'));
const STATE = path.join(TMP, 'watch.json');
const NOW = 1796739000000; // 2026-12-08T15:30:00Z-ish
const NOW_S = Math.floor(NOW / 1000);

function client({ configured = true, writeScope = true, pushes = {}, maxAgeDays = 7, onPush } = {}) {
  return {
    getStatus: async () => ({
      token: { configured, has_write_scope: writeScope },
      scope_warnings: writeScope ? [] : ['granted scope lacks activity:write'],
    }),
    buildAuthorizeUrl: (r) => `https://www.strava.com/oauth/authorize?client_id=276632&redirect_uri=${r || ''}`,
    autoPushMaxAgeDays: () => maxAgeDays,
    _readPushState: async () => ({ pushes }),
    pushWorkout: async (cid, device) => {
      if (onPush) onPush(cid, device);
      return { status: 'synced', activity_id: '123' };
    },
  };
}

function recorder() {
  const texts = [];
  const sendAlert = async (t) => {
    texts.push(t);
    return { sent: true };
  };
  sendAlert.texts = texts;
  return sendAlert;
}

(async () => {
  // 1. Missing write scope -> one alert with the authorize URL, no push attempt.
  {
    fs.rmSync(STATE, { force: true });
    const alerts = recorder();
    let pushed = 0;
    const c = client({ writeScope: false, onPush: () => pushed++ });
    const r1 = await runOnce({ client: c, sendAlert: alerts, statePath: STATE, now: NOW });
    assert.strictEqual(r1.needsAuth, true);
    assert.strictEqual(r1.reason, 'missing_write_scope');
    assert.strictEqual(r1.alerted, true);
    assert.strictEqual(pushed, 0, 'no push without write scope');
    assert(alerts.texts[0].includes('https://www.strava.com/oauth/authorize'), 'alert carries the URL');
    assert(alerts.texts[0].includes('activity:write'), 'alert names the missing scope');

    // 2. Same reason inside the repeat window -> silent.
    const r2 = await runOnce({ client: c, sendAlert: alerts, statePath: STATE, now: NOW + 60_000 });
    assert.strictEqual(r2.alerted, false);
    assert.strictEqual(alerts.texts.length, 1, 'no alert spam');

    // 3. Same reason after the window -> alert again.
    const r3 = await runOnce({ client: c, sendAlert: alerts, statePath: STATE, now: NOW + 7 * 3600 * 1000 });
    assert.strictEqual(r3.alerted, true);
    assert.strictEqual(alerts.texts.length, 2);
  }

  // 2. No token at all -> distinct reason.
  {
    fs.rmSync(STATE, { force: true });
    const alerts = recorder();
    const r = await runOnce({
      client: client({ configured: false }),
      sendAlert: alerts,
      statePath: STATE,
      now: NOW,
    });
    assert.strictEqual(r.reason, 'no_token');
    assert(alerts.texts[0].includes('No Strava token stored'));
  }

  // 3. Scope good: retry recent failures only, oldest first, capped per run.
  {
    fs.rmSync(STATE, { force: true });
    const alerts = recorder();
    const pushed = [];
    const pushes = {
      [`w_${NOW_S - 3600}_run`]: { status: 'failed', updated_at: '2026-12-08T10:00:00Z' },
      [`w_${NOW_S - 7200}_run`]: { status: 'pending', updated_at: '2026-12-08T09:00:00Z' },
      [`w_${NOW_S - 30 * 86400}_run`]: { status: 'failed', updated_at: '2026-11-08T09:00:00Z' },
      [`w_${NOW_S - 1800}_run`]: { status: 'synced', updated_at: '2026-12-08T12:00:00Z' },
    };
    const c = client({ pushes, onPush: (cid) => pushed.push(cid) });
    const r = await runOnce({ client: c, sendAlert: alerts, statePath: STATE, now: NOW });
    assert.strictEqual(r.needsAuth, false);
    assert.strictEqual(r.retried, 2, 'two retryable entries inside the age gate');
    assert.strictEqual(r.pushed, 2);
    assert.deepStrictEqual(pushed, [
      `w_${NOW_S - 7200}_run`,
      `w_${NOW_S - 3600}_run`,
    ], 'oldest first; synced and 30-day-old entries untouched');
    assert.strictEqual(alerts.texts.length, 0, 'no alert on success');
  }

  // 4. Push keeps failing -> one alert that names the run.
  {
    fs.rmSync(STATE, { force: true });
    const alerts = recorder();
    const cid = `w_${NOW_S - 600}_run`;
    const c = client({
      pushes: { [cid]: { status: 'failed', updated_at: '2026-12-08T10:00:00Z' } },
      onPush: () => {
        throw new Error('403 missing activity:write');
      },
    });
    const r = await runOnce({ client: c, sendAlert: alerts, statePath: STATE, now: NOW });
    assert.strictEqual(r.failed, 1);
    assert.strictEqual(r.alerted, true);
    assert(alerts.texts[0].includes(cid));
    assert(alerts.texts[0].includes('activity:write'));

    const again = await runOnce({ client: c, sendAlert: alerts, statePath: STATE, now: NOW + 60_000 });
    assert.strictEqual(again.alerted, false, 'failure alert also de-duplicated');
  }

  console.log('ALL STRAVA WATCHDOG TESTS PASSED!');
  fs.rmSync(TMP, { recursive: true, force: true });
})().catch((e) => {
  console.error('FAILED:', e.message);
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(1);
});
