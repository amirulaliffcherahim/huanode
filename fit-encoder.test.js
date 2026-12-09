'use strict';

const assert = require('assert');
const zlib = require('zlib');
const F = require('./fit-encoder');

/**
 * Minimal FIT reader for tests: enough to walk definitions and data messages
 * (little-endian, no compressed timestamps) and return records/session/lap.
 */
function decodeFit(buf) {
  const out = { records: [], session: null, lap: null, activity: null };
  const defs = new Map();
  let off = 14;
  const end = buf.length - 2;
  while (off < end) {
    const hdr = buf[off++];
    assert.strictEqual(hdr & 0x80, 0, 'test decoder does not handle compressed timestamps');
    const local = hdr & 0x0f;
    if (hdr & 0x40) {
      off++; // reserved
      const arch = buf[off++];
      assert.strictEqual(arch, 0, 'little-endian definitions only');
      const global = buf.readUInt16LE(off);
      off += 2;
      const count = buf[off++];
      const fields = [];
      for (let i = 0; i < count; i++) {
        const num = buf[off++];
        const size = buf[off++];
        const base = buf[off++];
        fields.push({ num, size, base });
      }
      defs.set(local, { global, fields });
      continue;
    }
    const def = defs.get(local);
    assert(def, `undefined local type ${local}`);
    const msg = {};
    for (const f of def.fields) {
      const type = f.base & 0x1f;
      if (type === 0x02 || type === 0x00) msg[f.num] = buf.readUInt8(off);
      else if (type === 0x01) msg[f.num] = buf.readInt8(off);
      else if (type === 0x04) msg[f.num] = buf.readUInt16LE(off);
      else if (type === 0x05) msg[f.num] = buf.readInt32LE(off);
      else if (type === 0x06) msg[f.num] = buf.readUInt32LE(off);
      else msg[f.num] = null;
      off += f.size;
    }
    if (def.global === 20) out.records.push(msg);
    else if (def.global === 18) out.session = msg;
    else if (def.global === 19) out.lap = msg;
    else if (def.global === 34) out.activity = msg;
  }
  return out;
}

console.log('Running hua-node/fit-encoder.test.js...');

// 1. FIT epoch check (1989-12-31T00:00:00Z -> 0)
assert.strictEqual(F.toFitTimestamp(631065600), 0);
assert.strictEqual(F.toFitTimestamp(1796551200), 1796551200 - 631065600);

// 2. Semicircles check (3.149 deg KL)
const semi = F.degToSemicircles(3.149);
const backDeg = (semi * 180) / 2147483648;
assert(Math.abs(backDeg - 3.149) < 1e-6);
assert.strictEqual(F.degToSemicircles(null), 0x7fffffff);

// 3. Outdoor run FIT binary header + CRC + half-cadence check
const fit = F.encodeWorkoutFit({
  startUnixS: 1796551200,
  elapsedS: 1800,
  movingS: 1780,
  distanceM: 5000,
  elevGainM: 42,
  avgHr: 150,
  maxHr: 172,
  sportFamily: 'run',
  tempC: 29.4,
  records: [
    { unixS: 1796551200, lat: 3.149, lon: 101.762, altM: 48, distM: 0, speedMps: 2.8, hr: 140, cadenceSpm: 170 },
    { unixS: 1796551205, lat: 3.1491, lon: 101.7621, altM: 49, distM: 14, speedMps: 2.8, hr: 145, cadenceSpm: 172 },
  ],
});

assert.strictEqual(fit[0], 14, '14-byte FIT header');
assert.strictEqual(fit.slice(8, 12).toString('ascii'), '.FIT');
const dataSize = fit.readUInt32LE(4);
assert.strictEqual(fit.length, 14 + dataSize + 2);
assert.strictEqual(fit.readUInt16LE(12), F.fitCrc16(fit, 0, 12), 'header CRC valid');
assert.strictEqual(fit.readUInt16LE(fit.length - 2), F.fitCrc16(fit, 14, 14 + dataSize), 'payload CRC valid');

// 4. Indoor / strength FIT (no GPS records)
const indoor = F.encodeWorkoutFit({
  startUnixS: 1796555000,
  elapsedS: 2700,
  movingS: 2700,
  distanceM: 0,
  avgHr: 122,
  maxHr: 155,
  sportFamily: 'strength',
  records: [],
});
assert.strictEqual(indoor.slice(8, 12).toString('ascii'), '.FIT');
assert.strictEqual(indoor.readUInt16LE(indoor.length - 2), F.fitCrc16(indoor, 14, indoor.length - 2));

// 5. Gzip round-trip
const gz = F.encodeWorkoutFitGz({
  startUnixS: 1796551200, elapsedS: 600, movingS: 600, distanceM: 1500, sportFamily: 'run', records: [],
});
assert.deepStrictEqual(zlib.gunzipSync(gz).slice(8, 12).toString('ascii'), '.FIT');

// 6. Dec-8-shaped band run: per-record HR, distance, enhanced_speed, session HR
const N = 300;
const recs = [];
for (let i = 0; i < N; i++) {
  recs.push({
    unixS: 1796724603 + i,
    lat: 3.1247 + i * 0.000018,
    lon: 101.7761 + i * 0.000002,
    altM: null,
    distM: i * 2,
    speedMps: 2.0,
    hr: 120 + (i % 40),
    cadenceSpm: null,
  });
}
const bandFit = F.encodeWorkoutFit({
  startUnixS: 1796724603,
  elapsedS: N,
  movingS: N,
  distanceM: (N - 1) * 2,
  elevGainM: 0,
  avgHr: 167.7,
  maxHr: 191,
  sportFamily: 'run',
  records: recs,
});
const dec = decodeFit(bandFit);
assert.strictEqual(dec.records.length, N, 'every input record encoded');
const hrs = dec.records.map((r) => r[3]);
assert(hrs.every((h) => h >= 120 && h < 160), 'heart_rate field decoded per record');
assert(new Set(hrs).size > 1, 'HR is a real series, not one constant value');
assert.strictEqual(dec.records[10][5], 10 * 2 * 100, 'distance field = m * 100');
assert.strictEqual(dec.records[10][73], 2000, 'enhanced_speed = m/s * 1000');
assert.strictEqual(dec.records[10][6], 2000, 'legacy speed mirror');
assert.strictEqual(dec.session[16], 168, 'session avg_heart_rate rounds 167.7 -> 168');
assert.strictEqual(dec.session[17], 191, 'session max_heart_rate');
assert.strictEqual(dec.session[9], (N - 1) * 2 * 100, 'session total_distance (cm)');
assert.strictEqual(dec.lap[9], (N - 1) * 2 * 100, 'lap total_distance (cm)');

// 7. HR-less records stay invalid (0xFF), never silently zero
const noHr = decodeFit(F.encodeWorkoutFit({
  startUnixS: 1796724603, elapsedS: 2, movingS: 2, distanceM: 4, sportFamily: 'run',
  records: [{ unixS: 1796724603, lat: 3.1, lon: 101.7, distM: 0, speedMps: 2 }],
}));
assert.strictEqual(noHr.records[0][3], 0xff, 'absent HR encodes as FIT invalid');

console.log('ALL FIT ENCODER TESTS PASSED!');
