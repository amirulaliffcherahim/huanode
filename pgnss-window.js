/**
 * Validity window of the six `HW_PGNSS_*` predicted-ephemeris blobs.
 *
 * Each file opens with an 84-slot index of `<u32 gpsSec, u32 offset, u32 len>`
 * at 2-hour spacing, so the group covers `[first, first + 168h]`. Those files
 * are a one-shot capture — nothing regenerates them — so once the window closes
 * they describe a sky that no longer exists. Serving them is worse than
 * refusing: the band then believes it is warm-started and never falls back to
 * the real-time RTCM 3.3 walk, which is a 10-minute cold start on an open field.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const PGNSS_SLOTS = 84;
const PGNSS_STEP_S = 7200;
const GPS_UNIX_OFFSET_S = 315964800; // 1980-01-06 -> 1970-01-01

function pgnssWindow(dir, nowMs = Date.now()) {
  const names = [];
  let first = null;
  let last = null;
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch (_) {
    return { files: [], expired: true, reason: 'pgnss dir missing' };
  }
  for (const f of entries) {
    if (!/^HW_PGNSS_[A-Z]+\.bin$/.test(f)) continue;
    let head;
    try {
      const fd = fs.openSync(path.join(dir, f), 'r');
      head = Buffer.alloc(4);
      fs.readSync(fd, head, 0, 4, 0);
      fs.closeSync(fd);
    } catch (_) {
      continue;
    }
    names.push(f.replace(/\.bin$/, ''));
    const gps0 = head.readUInt32LE(0);
    // 1.3e9..1.6e9 GPS seconds = 2021..2030; anything else is not an index table.
    if (gps0 < 1300000000 || gps0 > 1600000000) continue;
    if (first == null || gps0 < first) first = gps0;
    const end = gps0 + PGNSS_SLOTS * PGNSS_STEP_S;
    if (last == null || end > last) last = end;
  }
  if (first == null) return { files: names, expired: true, reason: 'no index table' };
  const nowGpsS = Math.floor(nowMs / 1000) - GPS_UNIX_OFFSET_S;
  return {
    files: names,
    first,
    last,
    from: new Date((first + GPS_UNIX_OFFSET_S) * 1000).toISOString(),
    to: new Date((last + GPS_UNIX_OFFSET_S) * 1000).toISOString(),
    expired: nowGpsS < first || nowGpsS > last,
  };
}

module.exports = { pgnssWindow, PGNSS_SLOTS, PGNSS_STEP_S, GPS_UNIX_OFFSET_S };
