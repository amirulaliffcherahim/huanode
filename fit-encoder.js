/**
 * Zero-dependency Garmin FIT 2.0 binary encoder for HuaBand -> Strava uploads.
 *
 * Verified FIT spec rules:
 *   - Epoch: 1989-12-31T00:00:00Z (unixSec - 631065600)
 *   - Lat/Lon: sint32 semicircles = Math.round(deg * 2147483648 / 180)
 *   - Running cadence: uint8 HALF-cadence (cycles/min, e.g. 85 for 170 spm)
 *   - Timers: uint32 milliseconds (value * 1000) for session & lap (indoor-safe)
 *   - CRC-16: official FIT nibble-table CRC on header and payload
 */
'use strict';

const zlib = require('zlib');

const FIT_EPOCH_UNIX_S = 631065600;
const SEMICIRCLE_SCALE = 2147483648 / 180;

// FIT base types (little-endian)
const T_ENUM = 0x00;   // 1B
const T_SINT8 = 0x01;  // 1B
const T_UINT8 = 0x02;  // 1B
const T_UINT16 = 0x84; // 2B
const T_SINT32 = 0x85; // 4B
const T_UINT32 = 0x86; // 4B

const CRC_TABLE = [
  0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401,
  0xa001, 0x6c00, 0x7800, 0xb401, 0x5000, 0x9c01, 0x8801, 0x4400,
];

function fitCrc16(buf, start = 0, end = buf.length) {
  let crc = 0;
  for (let i = start; i < end; i++) {
    const byte = buf[i];
    let tmp = CRC_TABLE[crc & 0x0f];
    crc = (crc >> 4) & 0x0fff;
    crc = crc ^ tmp ^ CRC_TABLE[byte & 0x0f];
    tmp = CRC_TABLE[crc & 0x0f];
    crc = (crc >> 4) & 0x0fff;
    crc = crc ^ tmp ^ CRC_TABLE[(byte >> 4) & 0x0f];
  }
  return crc & 0xffff;
}

function toFitTimestamp(unixSec) {
  return Math.max(0, Math.floor(unixSec - FIT_EPOCH_UNIX_S)) >>> 0;
}

function degToSemicircles(deg) {
  if (deg == null || !Number.isFinite(deg)) return 0x7fffffff;
  return Math.round(deg * SEMICIRCLE_SCALE) | 0;
}

function sportEnum(family) {
  const s = String(family || 'run').toLowerCase();
  if (s === 'run') return { sport: 1, subSport: 0 };       // running / generic
  if (s === 'treadmill') return { sport: 1, subSport: 1 }; // running / treadmill
  if (s === 'ride' || s === 'cycling') return { sport: 2, subSport: 0 };
  if (s === 'walk') return { sport: 11, subSport: 0 };
  if (s === 'strength') return { sport: 10, subSport: 20 }; // training / strength_training
  return { sport: 0, subSport: 0 };
}

class FitWriter {
  constructor() {
    this.chunks = [];
    this.defs = new Map();
  }

  define(localNum, globalMesgNum, fields) {
    // fields: [[fieldDefNum, size, baseType], ...]
    const buf = Buffer.alloc(6 + fields.length * 3);
    buf[0] = 0x40 | (localNum & 0x0f);
    buf[1] = 0; // reserved
    buf[2] = 0; // little-endian
    buf.writeUInt16LE(globalMesgNum, 3);
    buf[5] = fields.length;
    let off = 6;
    for (const [fnum, size, btype] of fields) {
      buf[off++] = fnum;
      buf[off++] = size;
      buf[off++] = btype;
    }
    this.chunks.push(buf);
    this.defs.set(localNum, fields);
  }

  write(localNum, values) {
    const fields = this.defs.get(localNum);
    let total = 1;
    for (const [, size] of fields) total += size;
    const buf = Buffer.alloc(total);
    buf[0] = localNum & 0x0f;
    let off = 1;
    for (let i = 0; i < fields.length; i++) {
      const [, size, btype] = fields[i];
      const v = values[i];
      if (btype === T_ENUM || btype === T_UINT8) {
        buf.writeUInt8(v == null ? 0xff : (v & 0xff), off);
      } else if (btype === T_SINT8) {
        buf.writeInt8(v == null ? 0x7f : Math.max(-127, Math.min(127, Math.round(v))), off);
      } else if (btype === T_UINT16) {
        buf.writeUInt16LE(v == null ? 0xffff : (Math.max(0, Math.min(0xfffe, Math.round(v)))), off);
      } else if (btype === T_SINT32) {
        buf.writeInt32LE(v == null ? 0x7fffffff : (v | 0), off);
      } else if (btype === T_UINT32) {
        buf.writeUInt32LE(v == null ? 0xffffffff : (Math.max(0, Math.round(v)) >>> 0), off);
      }
      off += size;
    }
    this.chunks.push(buf);
  }

  finish() {
    const data = Buffer.concat(this.chunks);
    const header = Buffer.alloc(14);
    header[0] = 14;          // header size
    header[1] = 0x20;        // protocol 2.0
    header.writeUInt16LE(2132, 2); // profile 21.32
    header.writeUInt32LE(data.length, 4);
    header.write('.FIT', 8, 4, 'ascii');
    header.writeUInt16LE(fitCrc16(header, 0, 12), 12);

    const trailer = Buffer.alloc(2);
    trailer.writeUInt16LE(fitCrc16(data, 0, data.length), 0);
    return Buffer.concat([header, data, trailer]);
  }
}

/**
 * Encode a canonical workout into a FIT 2.0 binary Buffer.
 *
 * `workout`: {
 *   startUnixS, elapsedS, movingS, distanceM, elevGainM,
 *   avgHr, maxHr, sportFamily, tempC,
 *   records: [{ unixS, lat, lon, altM, distM, speedMps, hr, cadenceSpm }]
 * }
 */
function encodeWorkoutFit(workout) {
  const startS = Math.floor(workout.startUnixS);
  const elapsedS = Math.max(1, Math.round(workout.elapsedS || workout.movingS || 60));
  const movingS = Math.max(1, Math.round(workout.movingS || elapsedS));
  const endS = startS + elapsedS;
  const distM = Math.max(0, Number(workout.distanceM || 0));
  const { sport, subSport } = sportEnum(workout.sportFamily);
  const recsForSpeed = Array.isArray(workout.records) ? workout.records : [];
  const recSpeeds = recsForSpeed
    .map((r) => Number(r.speedMps))
    .filter((v) => Number.isFinite(v) && v > 0);
  const avgSpeed =
    workout.avgSpeedMps != null
      ? Number(workout.avgSpeedMps)
      : distM > 0 && movingS > 0
        ? distM / movingS
        : recSpeeds.length
          ? recSpeeds.reduce((a, b) => a + b, 0) / recSpeeds.length
          : null;
  const maxSpeed =
    workout.maxSpeedMps != null
      ? Number(workout.maxSpeedMps)
      : recSpeeds.length
        ? Math.max(...recSpeeds)
        : avgSpeed;
  const spd16 = (v) => (v == null ? null : Math.min(65535, Math.round(v * 1000)));
  const spd32 = (v) => (v == null ? null : Math.round(v * 1000));
  const tempInt = workout.tempC != null && Number.isFinite(workout.tempC) ? Math.round(workout.tempC) : null;

  const w = new FitWriter();

  // 0: file_id (global 0)
  w.define(0, 0, [
    [0, 1, T_ENUM],   // type = 4 (activity)
    [1, 2, T_UINT16], // manufacturer = 255 (development)
    [2, 2, T_UINT16], // product = 1
    [4, 4, T_UINT32], // time_created
  ]);
  w.write(0, [4, 255, 1, toFitTimestamp(startS)]);

  // 1: event (global 21)
  w.define(1, 21, [
    [253, 4, T_UINT32], // timestamp
    [0, 1, T_ENUM],     // event (0 = timer)
    [1, 1, T_ENUM],     // event_type (0 = start, 4 = stop_all)
  ]);
  w.write(1, [toFitTimestamp(startS), 0, 0]);

  // 2: record (global 20)
  const recs = Array.isArray(workout.records) ? workout.records : [];
  if (recs.length > 0) {
    w.define(2, 20, [
      [253, 4, T_UINT32], // timestamp
      [0, 4, T_SINT32],   // position_lat (semicircles)
      [1, 4, T_SINT32],   // position_long (semicircles)
      [2, 2, T_UINT16],   // altitude = (m + 500) * 5
      [5, 4, T_UINT32],   // distance = m * 100
      [6, 2, T_UINT16],   // speed = m/s * 1000
      [73, 4, T_UINT32],  // enhanced_speed = m/s * 1000 (profile 21)
      [3, 1, T_UINT8],    // heart_rate (bpm)
      [4, 1, T_UINT8],    // cadence (HALF-cadence cycles/min for running!)
      [13, 1, T_SINT8],   // temperature (°C)
    ]);
    for (const r of recs) {
      const ts = toFitTimestamp(r.unixS != null ? r.unixS : startS);
      const lat = degToSemicircles(r.lat);
      const lon = degToSemicircles(r.lon);
      const alt = r.altM != null && Number.isFinite(r.altM) ? Math.round((r.altM + 500) * 5) : null;
      const dist = r.distM != null && Number.isFinite(r.distM) ? Math.round(r.distM * 100) : null;
      const spd = r.speedMps != null && Number.isFinite(r.speedMps) ? Math.round(r.speedMps * 1000) : null;
      const hr = r.hr != null && r.hr > 0 ? Math.round(r.hr) : null;
      // Running cadence in FIT MUST be half-cadence (cycles/min) so Strava doesn't double spm
      let cad = null;
      if (r.cadenceSpm != null && r.cadenceSpm > 0) {
        const raw = Number(r.cadenceSpm);
        cad = sport === 1 ? Math.round(raw > 115 ? raw / 2 : raw) : Math.round(raw);
      }
      w.write(2, [ts, lat, lon, alt, dist, spd, spd, hr, cad, tempInt]);
    }
  }

  // Stop timer event
  w.write(1, [toFitTimestamp(endS), 0, 4]);

  // 3: lap (global 19)
  w.define(3, 19, [
    [253, 4, T_UINT32], // timestamp
    [2, 4, T_UINT32],   // start_time
    [7, 4, T_UINT32],   // total_elapsed_time (ms)
    [8, 4, T_UINT32],   // total_timer_time (ms)
    [9, 4, T_UINT32],   // total_distance (cm)
    [15, 1, T_UINT8],   // avg_heart_rate
    [16, 1, T_UINT8],   // max_heart_rate
    [13, 2, T_UINT16],  // avg_speed (m/s * 1000)
    [14, 2, T_UINT16],  // max_speed (m/s * 1000)
    [110, 4, T_UINT32], // enhanced_avg_speed
    [111, 4, T_UINT32], // enhanced_max_speed
    [25, 1, T_ENUM],    // sport
    [39, 1, T_ENUM],    // sub_sport
  ]);
  w.write(3, [
    toFitTimestamp(endS),
    toFitTimestamp(startS),
    elapsedS * 1000,
    movingS * 1000,
    Math.round(distM * 100),
    workout.avgHr != null ? Math.round(workout.avgHr) : null,
    workout.maxHr != null ? Math.round(workout.maxHr) : null,
    spd16(avgSpeed),
    spd16(maxSpeed),
    spd32(avgSpeed),
    spd32(maxSpeed),
    sport,
    subSport,
  ]);

  // 4: session (global 18)
  w.define(4, 18, [
    [253, 4, T_UINT32], // timestamp
    [2, 4, T_UINT32],   // start_time
    [5, 1, T_ENUM],     // sport
    [6, 1, T_ENUM],     // sub_sport
    [7, 4, T_UINT32],   // total_elapsed_time (ms)
    [8, 4, T_UINT32],   // total_timer_time (ms)
    [9, 4, T_UINT32],   // total_distance (cm)
    [22, 2, T_UINT16],  // total_ascent (m)
    [16, 1, T_UINT8],   // avg_heart_rate
    [17, 1, T_UINT8],   // max_heart_rate
    [14, 2, T_UINT16],  // avg_speed (m/s * 1000)
    [15, 2, T_UINT16],  // max_speed (m/s * 1000)
    [124, 4, T_UINT32], // enhanced_avg_speed
    [125, 4, T_UINT32], // enhanced_max_speed
    [25, 2, T_UINT16],  // first_lap_index
    [26, 2, T_UINT16],  // num_laps
  ]);
  w.write(4, [
    toFitTimestamp(endS),
    toFitTimestamp(startS),
    sport,
    subSport,
    elapsedS * 1000,
    movingS * 1000,
    Math.round(distM * 100),
    workout.elevGainM != null ? Math.round(workout.elevGainM) : null,
    workout.avgHr != null ? Math.round(workout.avgHr) : null,
    workout.maxHr != null ? Math.round(workout.maxHr) : null,
    spd16(avgSpeed),
    spd16(maxSpeed),
    spd32(avgSpeed),
    spd32(maxSpeed),
    0,
    1,
  ]);

  // 5: activity (global 34)
  w.define(5, 34, [
    [253, 4, T_UINT32], // timestamp
    [0, 4, T_UINT32],   // total_timer_time (ms)
    [1, 2, T_UINT16],   // num_sessions
    [2, 1, T_ENUM],     // type = 0 (manual)
    [3, 1, T_ENUM],     // event = 26 (activity)
    [4, 1, T_ENUM],     // event_type = 1 (stop)
    [5, 4, T_UINT32],   // local_timestamp (UTC+8)
  ]);
  w.write(5, [
    toFitTimestamp(endS),
    movingS * 1000,
    1,
    0,
    26,
    1,
    toFitTimestamp(endS + 8 * 3600),
  ]);

  return w.finish();
}

function encodeWorkoutFitGz(workout) {
  return zlib.gzipSync(encodeWorkoutFit(workout));
}

module.exports = {
  FIT_EPOCH_UNIX_S,
  fitCrc16,
  toFitTimestamp,
  degToSemicircles,
  encodeWorkoutFit,
  encodeWorkoutFitGz,
};
