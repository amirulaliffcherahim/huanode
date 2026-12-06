#!/usr/bin/env node
/**
 * Suite 2 — seed a staging data dir with N years of synthetic telemetry.
 * Usage: node stress-seed.js [years=5] [dir=data-staging] [samplesPerDay=288]
 */
'use strict';

const fs = require('fs');
const path = require('path');

const YEARS = Number(process.argv[2] || 5);
const DIR = path.resolve(process.argv[3] || 'data-staging');
const PER_DAY = Number(process.argv[4] || 288);
const DEVICE = 'staging-device';
const DAYS = Math.round(YEARS * 365);

if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });

function fileFor(kind) {
  return path.join(DIR, `${kind}-${DEVICE.replace(/[^A-Za-z0-9]/g, '_')}.jsonl`);
}

function reset(kind) {
  fs.writeFileSync(fileFor(kind), '');
}

function append(kind, rows) {
  if (!rows.length) return;
  fs.appendFileSync(fileFor(kind), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

const nowS = Math.floor(Date.now() / 1000);
const startS = nowS - DAYS * 86400;

console.log(`Seeding ${YEARS}y (${DAYS} days, ${PER_DAY} samples/day) into ${DIR} ...`);
const t0 = Date.now();

for (const k of ['samples', 'totals', 'sleep', 'sleep_stages', 'workouts', 'hrv']) reset(k);

let batch = [];
let totalSamples = 0;
for (let d = 0; d < DAYS; d++) {
  const dayStart = startS + d * 86400;
  const day = new Date(dayStart * 1000).toISOString().slice(0, 10);
  const step = Math.floor(86400 / PER_DAY);
  let steps = 0;

  for (let i = 0; i < PER_DAY; i++) {
    const ts = dayStart + i * step;
    const add = i > 6 && i < 22 ? Math.round(Math.random() * 40) : 0;
    steps += add;
    batch.push({
      ts,
      steps: add,
      calories: Math.round(add * 0.05),
      distance: add * 0.75,
      hr: i > 6 && i < 22 ? 70 + Math.round(Math.random() * 50) : 46 + Math.round(Math.random() * 8),
      spo2: 95 + Math.round(Math.random() * 4),
      rhr: 50 + Math.round(Math.random() * 6),
    });
    totalSamples++;
    if (batch.length >= 20000) {
      append('samples', batch);
      batch = [];
    }
  }
  append('totals', [{ day, steps, calories: Math.round(steps * 0.05), distance: steps * 0.75 }]);

  // Sleep stages for ~80% of nights
  if (d % 5 !== 0) {
    const bed = dayStart - 6 * 3600; // 22:00 MYT prev day approx
    const stages = [];
    const order = ['light', 'deep', 'light', 'rem', 'light', 'awake'];
    for (let m = 0; m < 420; m++) {
      stages.push({ ts: bed + m * 60, name: order[Math.floor(m / 70) % order.length], status: 2 });
    }
    append('sleep_stages', stages);
    append('hrv', [{ ts: bed + 200 * 60, rmssd_ms: 40 + Math.random() * 25, ln_rmssd: Math.log(40 + Math.random() * 25), valid_beats: 900, avg_sqi: 92 }]);
  }
}
append('samples', batch);

// ~1200 workouts with 1 Hz GPS where applicable
const workouts = [];
const dayList = Array.from({ length: DAYS }, (_, d) => new Date((startS + d * 86400) * 1000).toISOString().slice(0, 10));
for (let w = 0; w < Math.min(1200, DAYS); w++) {
  const day = dayList[Math.floor((w / Math.min(1200, DAYS)) * DAYS)];
  const startS2 = Math.floor(Date.parse(`${day}T10:00:00Z`) / 1000);
  const durS = 1800 + Math.round(Math.random() * 2400);
  const distM = Math.round(durS * (2.3 + Math.random() * 0.9));
  const track = [];
  let lat = 3.15;
  let lon = 101.75;
  let cum = 0;
  for (let i = 0; i < Math.min(durS, 3600); i++) {
    lat += (Math.random() - 0.48) * 0.00004;
    lon += (Math.random() - 0.48) * 0.00004;
    cum += distM / Math.min(durS, 3600);
    track.push({
      timestampSec: startS2 + i,
      lat: Number(lat.toFixed(6)),
      lon: Number(lon.toFixed(6)),
      altitude: 50 + Math.round(Math.random() * 20),
      distance: Math.round(cum),
      speed: 2.6,
      heartRate: 130 + Math.round(Math.random() * 40),
    });
  }
  workouts.push({
    number: w + 1,
    typeName: 'Outdoor run',
    startTime: startS2,
    duration: durS,
    distance: distM,
    avgHeartRate: 150,
    maxHeartRate: 178,
    track,
  });
  if (workouts.length >= 25) {
    append('workouts', workouts);
    workouts.length = 0;
  }
}
append('workouts', workouts);

console.log(
  `Seeded ${totalSamples.toLocaleString()} samples, ${DAYS} days, ~1200 workouts in ${((Date.now() - t0) / 1000).toFixed(1)}s`
);
for (const k of ['samples', 'totals', 'sleep_stages', 'workouts', 'hrv']) {
  const p = fileFor(k);
  console.log(`  ${k}: ${(fs.statSync(p).size / 1048576).toFixed(1)} MB`);
}
