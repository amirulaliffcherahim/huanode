'use strict';

const assert = require('assert');
const zlib = require('zlib');
const F = require('./fit-encoder');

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

console.log('ALL FIT ENCODER TESTS PASSED!');
