#!/usr/bin/env node
/**
 * One-shot Open-Meteo Archive weather backfill for historical outdoor runs.
 *
 * Uses each run's actual start_latlng + hourly midpoint UTC, skips indoor/no-GPS
 * runs, deduplicates by (rounded lat/lon, UTC date), and throttles requests (350ms)
 * to avoid 429 rate limits.
 *
 * Run: node backfill-weather.js
 */
'use strict';

const https = require('https');
const endurance = require('./endurance-store');
const stravaStore = require('./strava-store');
const S = require('./science');

const DELAY_MS = 350;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fetchArchiveDay(lat, lon, utcDate) {
  return new Promise((resolve) => {
    const url =
      `https://archive-api.open-meteo.com/v1/archive?latitude=${lat}&longitude=${lon}` +
      `&start_date=${utcDate}&end_date=${utcDate}` +
      `&hourly=temperature_2m,relative_humidity_2m,dew_point_2m,wind_speed_10m&timezone=UTC`;
    https.get(url, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolve({ error: `HTTP ${res.statusCode}` });
      }
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve({ data: JSON.parse(body) });
        } catch (e) {
          resolve({ error: e.message });
        }
      });
    }).on('error', (e) => resolve({ error: e.message }));
  });
}

async function main() {
  const index = await endurance.buildWorkoutIndex('default');
  const existingWx = endurance.getWeatherMap().weather;
  const actsRes = await stravaStore.getActivities(new URLSearchParams('limit=500'));
  const byStravaId = new Map();
  for (const a of actsRes.activities || []) byStravaId.set(String(a.id), a);

  // Pull start_latlng from raw Strava details/DB when needed
  const dayCache = new Map();
  let filled = 0;
  let skippedExisting = 0;
  let skippedNoGps = 0;
  let failed = 0;

  for (const w of Object.values(index.workouts)) {
    if (existingWx[w.canonical_id]) {
      skippedExisting++;
      continue;
    }
    const sid = w.sources?.strava?.id;
    let lat = null;
    let lon = null;
    if (sid) {
      const det = await stravaStore.getActivityDetail(sid);
      const ll = det?.streams?.latlng?.[0];
      if (Array.isArray(ll) && ll.length >= 2) {
        lat = Number(ll[0]);
        lon = Number(ll[1]);
      }
    }
    if (lat == null || lon == null || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      skippedNoGps++;
      continue;
    }

    const startMs = Date.parse(w.start_utc);
    const midMs = startMs + ((w.summary.moving_s || 0) * 500);
    const midDt = new Date(midMs);
    const utcDate = midDt.toISOString().slice(0, 10);
    const hourUtc = midDt.getUTCHours();

    const rLat = S.round(lat, 2);
    const rLon = S.round(lon, 2);
    const cacheKey = `${rLat}_${rLon}_${utcDate}`;
    let dayData = dayCache.get(cacheKey);
    if (!dayData) {
      const res = await fetchArchiveDay(rLat, rLon, utcDate);
      if (res.data) {
        dayData = res.data;
        dayCache.set(cacheKey, dayData);
      } else {
        failed++;
        console.log(`  fail ${w.canonical_id} (${utcDate}): ${res.error}`);
      }
      await sleep(DELAY_MS);
    }
    if (!dayData || !dayData.hourly) continue;
    const h = dayData.hourly;
    const idx = S.clamp(hourUtc, 0, (h.temperature_2m || []).length - 1);
    const temp = h.temperature_2m?.[idx];
    const rh = h.relative_humidity_2m?.[idx];
    const wind = h.wind_speed_10m?.[idx];
    if (temp == null || rh == null) {
      failed++;
      continue;
    }
    endurance.saveWeatherForWorkout(w.canonical_id, {
      source: 'open-meteo-backfill',
      lat: S.round(lat, 3),
      lon: S.round(lon, 3),
      temp_c: temp,
      rh_pct: rh,
      wind_mps: wind != null ? wind / 3.6 : null,
    });
    filled++;
  }

  console.log(
    `Weather backfill done: filled=${filled}, skipped_existing=${skippedExisting}, skipped_no_gps=${skippedNoGps}, failed=${failed}, api_calls=${dayCache.size}`
  );
  await endurance.buildDailyRollup('default');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
