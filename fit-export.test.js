process.env.DATA_DIR =
  process.env.DATA_DIR || require('path').join(__dirname, '.tmp-test-fit');
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');
const test = require('node:test');
const { after, before } = require('node:test');
const { spawn } = require('child_process');

const store = require('./health-store');
const endurance = require('./endurance-store');
const pusher = require('./strava-pusher');

const MAC = 'D8:CC:98:E7:18:77';
const GPS_START = Math.floor(Date.parse('2026-12-11T10:16:37Z') / 1000);
const FLAT_START = Math.floor(Date.parse('2026-12-13T10:06:15Z') / 1000);

async function decode(buffer) {
  const { Decoder, Stream } = await import('@garmin/fitsdk');
  const decoder = new Decoder(Stream.fromBuffer(buffer));
  return decoder.read().messages;
}

function seed() {
  const track = [];
  for (let i = 0; i < 400; i++) {
    track.push({
      ts: GPS_START + i,
      lat: 3.1244 + i * 1e-6,
      lon: 101.7748 + i * 1e-6,
      spd: 1.6 + (i % 7) * 0.03,
      hr: 120 + (i % 64),
      cadence: 150 + (i % 35),
    });
  }
  store.append('workouts', MAC, [
    {
      number: 3,
      startTime: GPS_START,
      endTime: GPS_START + 400,
      type: 1,
      typeName: 'Outdoor run',
      duration: 400,
      distance: 5100,
      maxHeartRate: 183,
      minHeartRate: 98,
      zoneSeconds: [50, 90, 40, 90, 5],
      zoneBounds: [120, 135, 150, 165, 180, 190],
      track,
    },
    {
      number: 5,
      startTime: FLAT_START,
      endTime: FLAT_START + 900,
      type: 1,
      typeName: 'Outdoor run',
      duration: 900,
      distance: 3380,
      maxHeartRate: 194,
      minHeartRate: 103,
      zoneSeconds: [60, 95, 40, 420, 265],
      zoneBounds: [120, 135, 150, 165, 180, 190],
      track: [],
    },
  ]);
  const samples = [];
  for (let i = 0; i <= 15; i++) {
    samples.push({
      ts: FLAT_START + i * 60,
      hr: 150 + i,
      rhr: 52,
      steps: 100,
    });
  }
  store.append('samples', MAC, samples);
}

function cidFor(number) {
  return `band_${number === 3 ? GPS_START : FLAT_START}`;
}

before(async () => {
  seed();
  endurance.invalidateRamCache();
});

test('GPS run FIT: default device keeps GPS, HR, cadence and session speeds', async () => {
  const idx = await endurance.buildWorkoutIndex(MAC);
  const id = Object.values(idx.workouts).find((w) => w.sources?.band?.number === 3).canonical_id;
  const buf = await pusher.buildWorkoutFit(id, 'default');
  const messages = await decode(buf);
  const recs = messages.recordMesgs || [];
  const session = messages.sessionMesgs?.[0] || {};
  const laps = messages.lapMesgs?.[0] || {};
  const gps = recs.filter((r) => r.positionLat !== undefined && r.positionLong !== undefined);
  const hrs = recs.map((r) => r.heartRate).filter((v) => v != null);
  const cad = recs.map((r) => r.cadence).filter((v) => v != null);
  assert.ok(gps.length > 300, `gps points ${gps.length}`);
  assert.ok(hrs.length > 300);
  assert.notStrictEqual(Math.min(...hrs), Math.max(...hrs), 'HR must vary');
  assert.ok(Math.min(...cad) >= 55 && Math.max(...cad) <= 110, `half-SPM cadence ${Math.min(...cad)}-${Math.max(...cad)}`);
  assert.strictEqual(session.maxHeartRate, 183, 'session max HR matches band peak');
  assert.ok(session.enhancedAvgSpeed > 0, 'enhanced avg speed');
  assert.ok((session.enhancedMaxSpeed || session.maxSpeed || 0) <= 6.5, 'no GPS speed spikes');
  assert.ok(laps.enhancedAvgSpeed > 0, 'lap enhanced avg speed');
});

test('trackless run FIT: default device restores HR stream from samples-mac', async () => {
  const idx = await endurance.buildWorkoutIndex(MAC);
  const id = Object.values(idx.workouts).find((w) => w.sources?.band?.number === 5).canonical_id;
  const buf = await pusher.buildWorkoutFit(id, 'default');
  const messages = await decode(buf);
  const recs = messages.recordMesgs || [];
  const session = messages.sessionMesgs?.[0] || {};
  const hrs = recs.map((r) => r.heartRate).filter((v) => v != null);
  assert.ok(recs.length > 50, 'records');
  assert.ok(hrs.length > 50, `HR records ${hrs.length}`);
  assert.notStrictEqual(Math.min(...hrs), Math.max(...hrs), 'HR varies');
  assert.ok(session.avgHeartRate > 0, `avg HR ${session.avgHeartRate}`);
  const ts = recs.map((r) => r.timestamp.getTime());
  const times = ts.slice(1).map((t, i) => t - ts[i]);
  assert.ok(times.every((d) => d > 0), 'timestamps monotonic');
  const dist = recs.map((r) => r.distance);
  const dd = dist.slice(1).map((d, i) => d - dist[i]);
  assert.ok(dd.every((d) => d >= 0), 'distance monotonic');
});

test('/api/workouts/fit works without ?device= for both runs', async () => {
  const port = 18000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [path.join(__dirname, 'hua-node.js')], {
    cwd: __dirname,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: process.env.DATA_DIR,
      API_TOKEN: '',
      DATA_KEY: '',
      AGNSS_RINEX: '0',
    },
    stdio: 'ignore',
  });
  const fetchMeta = (id) =>
    new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/api/workouts/fit/${id}?meta=1`, (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); } catch (e) { reject(e); }
        });
      });
      req.on('error', reject);
    });
  const fetchFit = (id) =>
    new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/api/workouts/fit/${id}`, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, buf: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.setTimeout(5000, () => req.destroy(new Error('timeout')));
    });
  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      await new Promise((r) => setTimeout(r, 150));
      up = await new Promise((resolve) => {
        const req = http.get(`http://127.0.0.1:${port}/api/health/state?device=${MAC}`, (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        });
        req.on('error', () => resolve(false));
      });
    }
    assert.ok(up, 'test server did not start');
    for (const [number, expectGps] of [[3, true], [5, false]]) {
      const idx = await endurance.buildWorkoutIndex(MAC);
      const id = Object.values(idx.workouts).find((w) => w.sources?.band?.number === number).canonical_id;
      const res = await fetchFit(id);
      assert.strictEqual(res.status, 200);
      if (expectGps) {
        const meta = await fetchMeta(id);
        assert.strictEqual(meta.status, 200);
        assert.ok(meta.body.bytes > 0, 'meta.bytes');
      }
      const messages = await decode(res.buf);
      const recs = messages.recordMesgs || [];
      const gps = recs.filter((r) => r.positionLat !== undefined).length;
      const hrs = recs.filter((r) => r.heartRate != null).length;
      if (expectGps) {
        assert.ok(gps > 300, `route gps ${gps}`);
        assert.ok(hrs > 300, `route hr ${hrs}`);
      } else {
        assert.ok(hrs > 50, `route hr ${hrs}`);
      }
      assert.ok((messages.sessionMesgs?.[0]?.enhancedAvgSpeed || 0) > 0);
    }
  } finally {
    child.kill('SIGKILL');
  }
});

after(() => {
  try {
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  } catch (_) {}
});
