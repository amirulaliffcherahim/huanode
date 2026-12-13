/**
 * `HW_PGNSS_*` is a one-shot 7-day predicted-ephemeris capture. Serving it past
 * its index window is what leaves the band warm-started on a sky that no longer
 * exists, so the window check has to be exact.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const test = require('node:test');

const { pgnssWindow, PGNSS_SLOTS, PGNSS_STEP_S, GPS_UNIX_OFFSET_S } =
  require('./pgnss-window.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hua-pgnss-'));

function slot0(gpsSec) {
  const b = Buffer.alloc(12);
  b.writeUInt32LE(gpsSec, 0);
  b.writeUInt32LE(0x54, 4);
  b.writeUInt32LE(0x10, 8);
  return b;
}

function writeFilesAt(dir, gpsSec) {
  for (const n of ['HW_PGNSS_GPS', 'HW_PGNSS_GALILEO']) {
    fs.writeFileSync(path.join(dir, `${n}.bin`), slot0(gpsSec));
  }
}

const unixOf = (gpsS) => (gpsS + GPS_UNIX_OFFSET_S) * 1000;

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('a window that contains now is live', () => {
  const dir = fs.mkdtempSync(path.join(TMP, 'live-'));
  const gps0 = 1480000000;
  writeFilesAt(dir, gps0);
  const win = pgnssWindow(dir, unixOf(gps0 + PGNSS_SLOTS * PGNSS_STEP_S - 3600));
  assert.strictEqual(win.expired, false);
  assert.strictEqual(win.files.length, 2);
  assert.strictEqual(win.first, gps0);
  assert.strictEqual(win.last, gps0 + PGNSS_SLOTS * PGNSS_STEP_S);
});

test('one hour past the last slot is expired', () => {
  const dir = fs.mkdtempSync(path.join(TMP, 'expired-'));
  const gps0 = 1480528800; // the deployed capture: 2026-12-05T18:00Z -> +168h
  writeFilesAt(dir, gps0);
  const past = pgnssWindow(dir, unixOf(gps0 + PGNSS_SLOTS * PGNSS_STEP_S + 3600));
  assert.strictEqual(past.expired, true);
  assert.strictEqual(past.from, '2026-12-05T18:00:00.000Z');
  assert.strictEqual(past.to, '2026-12-12T18:00:00.000Z');
  // A file that is not an index table (HW_PGNSS_EXTRA shape) is still listed but
  // cannot be used to decide the window.
  assert.strictEqual(past.files.length, 2);
});

test('files without a plausible index table are never treated as fresh', () => {
  const dir = fs.mkdtempSync(path.join(TMP, 'indexless-'));
  fs.writeFileSync(path.join(dir, 'HW_PGNSS_EXTRA.bin'), Buffer.from([6, 0, 0, 0]));
  const win = pgnssWindow(dir, Date.now());
  assert.strictEqual(win.expired, true);
  assert.strictEqual(win.reason, 'no index table');
  assert.strictEqual(win.from, undefined);
});

test('a missing directory is expired, not a crash', () => {
  const win = pgnssWindow(path.join(TMP, 'nope'), Date.now());
  assert.strictEqual(win.expired, true);
  assert.deepStrictEqual(win.files, []);
});
