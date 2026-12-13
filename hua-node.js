#!/usr/bin/env node
/**
 * hua-node — minimal companion service for HuaBand.
 *
 * Only job right now: serve a fresh RTCM 3.3 ephemeris blob for
 * GET /api/agnss/rtcm33, which HuaBand uploads to the band over 1F/* + 1C/*.
 * The verified capture shows the band accepts plain RTCM 3.3 (0xD3 preamble).
 *
 * Sources, in order:
 *   1. NTRIP caster  (NTRIP_URL, free mounts exist at rtk2go.com)
 *   2. local file    (AGNSS_FILE, e.g. a saved .rtcm/.bin)
 *   3. HTTP mirror   (AGNSS_HTTP)
 *
 * Zero dependencies.  Run:  node hua-node.js
 */
'use strict';

const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');
const { URL } = require('url');
const { rinexToRtcm } = require('./rinex2rtcm.js');
const store = require('./health-store.js');
const analytics = require('./analytics.js');
const percentiles = require('./percentiles.js');
const aiPlanner = require('./ai-planner.js');
const G = require('./planner-guardrails.js');
const calendarPayload = require('./calendar-payload.js');

let mcpHttp = null;
const queue = require('./sync-queue.js');
const wfMaker = require('./watchface-maker.js');
const hwtUnpack = require('./hwt-unpack.js');
const strava = require('./strava-store.js');
const science = require('./science.js');
const endurance = require('./endurance-store.js');
const stravaPusher = require('./strava-pusher.js');
const fitQueue = require('./fit-upload-queue.js');
const achievements = require('./achievements.js');
const risk = require('./risk.js');

const PORT = Number(process.env.PORT || 8787);
const NTRIP_URL = process.env.NTRIP_URL || '';       // e.g. http://user:pass@caster:2101/MOUNT
const NTRIP_SECONDS = Number(process.env.NTRIP_SECONDS || 25);
const AGNSS_FILE = process.env.AGNSS_FILE || '';     // fallback file
const AGNSS_HTTP = process.env.AGNSS_HTTP || '';     // fallback mirror
const CACHE_MS = Number(process.env.CACHE_SECONDS || 900) * 1000; // 15 min

let cache = { at: 0, buf: null, source: 'none' };

// RINEX mode is the default: free, no account, no caster, no credentials.
const RINEX_MODE = process.env.AGNSS_RINEX !== '0';
const RINEX_BASE = process.env.RINEX_BASE || 'https://igs.bkg.bund.de/root_ftp/IGS/BRDC';
const RINEX_MAX_BYTES = Number(process.env.RINEX_MAX_BYTES || 7400); // match official blob size

const log = (...a) => console.log(new Date().toISOString(), ...a);

/** One device id per request. Before the band MAC was known the app sent
 *  `default`/`unknown`; those buckets do not exist here, so map them to the
 *  bucket that holds the data. Runs, marks, sessions and done ticks then agree
 *  whatever id the caller used. */
function requestDevice(raw) {
  return store.resolveDevice('workouts', raw || 'default');
}

/** Percentile report inputs: run-calibrated VDOT, race predictions, HR VO2. */
function buildPercentileReport(device) {
  return endurance.getPmcResponse(30, device).then((pmc) => {
    const day = pmc.latest_day || {};
    const vdot = day.fitness && day.fitness.vdot_current;
    const preds = (day.fitness && day.fitness.predictions_s) || {};
    const a = analytics.handleAnalytics(new URLSearchParams({ device, days: '30' }));
    return percentiles.buildReport({
      profile: endurance.getProfile(),
      physiology: {
        ...a.physiology,
        vo2Max: vdot || a.physiology.vo2Max,
        vo2MaxSource: vdot ? 'vdot' : 'uth',
      },
      predictions: {
        pace5kSec: preds['5k'] || a.predictions.pace5kSec,
        t10kSec: preds['10k'] || a.predictions.t10kSec,
        tHalfSec: preds['hm'] || a.predictions.tHalfSec,
      },
    });
  }).then((report) => {
    // The rollup behind this report holds decoded tracks; release it before
    // the 300 MB pm2 cap turns a percentile read into a restart.
    endurance.invalidateRamCache();
    return report;
  });
}

/** Collect RTCM3 frames from a stream until we have >= minBytes. */
function collectRtcm(stream, minBytes, timeoutMs, done) {
  const out = [];
  let total = 0;
  let timer = setTimeout(() => finish(new Error('timeout')), timeoutMs);

  function finish(err) {
    if (timer) clearTimeout(timer);
    timer = null;
    stream.removeListener('data', onData);
    done(err, err ? null : Buffer.concat(out));
  }

  function onData(chunk) {
    // keep only bytes that look like RTCM3 (0xD3 + 6-bit length) to strip NTRIP headers
    for (let i = 0; i < chunk.length - 2; i++) {
      if (chunk[i] !== 0xd3) continue;
      const len = ((chunk[i + 1] & 0x03) << 8) | chunk[i + 2];
      if (len < 12 || len > 1029) continue;
      const end = i + 3 + len + 2; // payload + CRC24
      if (end > chunk.length) break;
      out.push(chunk.subarray(i, end));
      total += end - i;
      i = end - 1;
    }
    if (total >= minBytes) finish(null);
  }

  stream.on('data', onData);
  stream.on('error', finish);
}

/** Pull RTCM from an NTRIP v1 caster (anonymous or user:pass in the URL). */
function fetchNtrip(ntripUrl, minBytes, cb) {
  const u = new URL(ntripUrl);
  const auth = u.username
    ? 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')
    : null;
  const sock = net.connect(Number(u.port || 2101), u.hostname, () => {
    const path = u.pathname.replace(/^\//, '') || 'RTCM32';
    const headers =
      `GET /${path} HTTP/1.0\r\n` +
      'User-Agent: NTRIP hua-node/1.0\r\n' +
      'Ntrip-Version: Ntrip/2.0\r\n' +
      (auth ? `Authorization: ${auth}\r\n` : '') +
      '\r\n';
    sock.write(headers);
  });
  sock.setTimeout(NTRIP_SECONDS * 1000, () => sock.destroy(new Error('ntrip socket timeout')));
  collectRtcm(sock, minBytes, NTRIP_SECONDS * 1000, (err, buf) => {
    try { sock.destroy(); } catch (_) {}
    cb(err, buf);
  });
}

function fetchHttp(url, minBytes, cb) {
  const lib = url.startsWith('https:') ? https : http;
  const req = lib.get(url, (res) => {
    if (res.statusCode !== 200) {
      res.resume();
      return cb(new Error(`HTTP ${res.statusCode}`));
    }
    collectRtcm(res, minBytes, 20000, cb);
  });
  req.on('error', cb);
  req.setTimeout(20000, () => req.destroy(new Error('http timeout')));
}

/** Download today's (or yesterday's) IGS broadcast nav and convert to RTCM. */
function fetchRinex(minBytes, cb) {
  const now = new Date();
  const tryDay = (offset, next) => {
    const d = new Date(now.getTime() - offset * 86400000);
    const yyyy = d.getUTCFullYear();
    const doy = String(Math.floor((d - Date.UTC(yyyy, 0, 1)) / 86400000) + 1).padStart(3, '0');
    const base = `${RINEX_BASE}/${yyyy}/${doy}/`;
    https.get(base, (res) => {
      if (res.statusCode !== 200) { res.resume(); return next(new Error(`dir ${res.statusCode}`)); }
      let html = '';
      res.on('data', (c) => (html += c));
      res.on('end', () => {
        const m = html.match(/BRDC\w+_R_\d{7}0000_01D_MN\.rnx\.gz/);
        if (!m) return next(new Error('no RINEX file in listing'));
        const url = base + m[0];
        https.get(url, (r2) => {
          if (r2.statusCode !== 200) { r2.resume(); return next(new Error(`file ${r2.statusCode}`)); }
          const chunks = [];
          r2.on('data', (c) => chunks.push(c));
          r2.on('end', () => {
            try {
              const text = zlib.gunzipSync(Buffer.concat(chunks)).toString('utf8');
              let { buffer, gpsCount } = rinexToRtcm(text);
              if (!gpsCount) return next(new Error('no GPS records'));
              if (buffer.length > RINEX_MAX_BYTES) {
                const keep = Math.floor(RINEX_MAX_BYTES / 66) * 66;
                buffer = buffer.subarray(0, keep);
              }
              log(`rinex: ${url.split('/').pop()} -> ${gpsCount} GPS eph, ${buffer.length} B`);
              cb(null, buffer);
            } catch (e) {
              next(e);
            }
          });
        }).on('error', next);
      });
    }).on('error', next);
  };
  tryDay(0, (e0) => {
    log('rinex today failed:', e0.message, '- trying yesterday');
    tryDay(1, (e1) => {
      log('rinex yesterday failed:', e1.message);
      cb(e1);
    });
  });
}

/** Resolve the ephemeris blob, using cache when fresh. */
function getAgnss(cb) {
  const now = Date.now();
  if (cache.buf && now - cache.at < CACHE_MS) {
    return cb(null, cache.buf, cache.source + ' (cache)');
  }
  const minBytes = 6000; // capture uploaded ~7.4 KB

  const done = (err, buf, source) => {
    if (err || !buf || !buf.length) return cb(err || new Error('empty'));
    cache = { at: Date.now(), buf, source };
    log(`agnss refreshed from ${source}: ${buf.length} B sha256=${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16)}`);
    cb(null, buf, source);
  };

  if (RINEX_MODE) {
    return fetchRinex(minBytes, (err, buf) => {
      if (!err) return done(null, buf, 'rinex');
      if (NTRIP_URL) return fetchNtrip(NTRIP_URL, minBytes, (e2, b2) => {
        if (!e2) return done(null, b2, 'ntrip');
        fallback(done);
      });
      fallback(done);
    });
  }
  if (NTRIP_URL) {
    return fetchNtrip(NTRIP_URL, minBytes, (err, buf) => {
      if (!err) return done(null, buf, 'ntrip');
      log('ntrip failed:', err.message);
      fallback(done);
    });
  }
  fallback(done);
}

function fallback(done) {
  if (AGNSS_HTTP) {
    return fetchHttp(AGNSS_HTTP, 6000, (err, buf) => {
      if (!err) return done(null, buf, 'http');
      log('http mirror failed:', err.message);
      fromFile(done);
    });
  }
  fromFile(done);
}

function fromFile(done) {
  if (!AGNSS_FILE) return done(new Error('no AGNSS source configured'));
  fs.readFile(AGNSS_FILE, (err, buf) => {
    if (err) return done(err);
    done(null, buf, 'file');
  });
}

/**
 * Validity window of the six `HW_PGNSS_*` predicted-ephemeris blobs. Each file
 * opens with an 84-slot index of `<u32 gpsSec, ...>` at 2-hour spacing, so the
 * group only describes the sky for `[first, first + 168h]`.
 */
const { pgnssWindow } = require('./pgnss-window.js');

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);

  // ---------- MCP (stateless Streamable HTTP) ----------
  // Lazy require keeps the SDK (and its zod copy) out of RAM for REST-only days.
  if (u.pathname === '/mcp') {
    if (!mcpHttp) mcpHttp = require('./mcp-server.js').createMcpHttpHandler();
    return mcpHttp(req, res);
  }


  // ---------- health store (server-side home for band data) ----------
  // Protect both reads and writes on /api/health/* when API_TOKEN is set
  // (safe for public Cloudflare Tunnel exposure).
  const needsToken =
    store.API_TOKEN &&
    req.headers['x-huaband-token'] !== store.API_TOKEN;

  if (u.pathname.startsWith('/api/health/')) {
    if (needsToken) return store.json(res, 401, { error: 'bad token' });

    if (req.method === 'POST') {
      return store.readBody(req, (err, body) => {
        if (err) return store.json(res, 400, { error: err.message });
        try {
          switch (u.pathname) {
            case '/api/health/samples': return store.json(res, 200, store.handleSamples(body));
            case '/api/health/sleep': return store.json(res, 200, store.handleSleep(body));
            case '/api/health/totals': return store.json(res, 200, store.handleTotals(body));
            case '/api/health/workouts': {
              const out = store.handleWorkouts(body);
              // New workouts change the percentile inputs.
              percentiles.invalidateReportCache(body.device || 'default');
              // Fire-and-forget: the push runs on its own serialized queue so
              // this response is never held open. Disabled unless
              // STRAVA_AUTO_PUSH=1 (see strava-pusher.enqueueAutoPush).
              // Sync -> build .fit -> upload with the cached browser session -> delete
              // the staged file. Fire and forget; the queue is serial.
              if (fitQueue.enabled()) {
                const dev = body.device || 'default';
                const q = fitQueue.enqueue(out.accepted || [], dev);
                if (q.queued > 0) {
                  fitQueue
                    .drain({ alert: require('./strava-watch').postTelegram, buildFit: (cid) => stravaPusher.buildWorkoutFit(cid, dev) })
                    .catch(() => {});
                }
              }
              stravaPusher
                .enqueueAutoPush(out.accepted || [], body.device || 'default')
                .then((r) => { out.strava_auto_push = r; })
                .catch(() => {});
              return store.json(res, 200, out);
            }
            case '/api/health/sleep_stages': return store.json(res, 200, store.handleSleepStages(body));
            case '/api/health/hrv': return store.json(res, 200, store.handleHrv(body));
            default: return store.json(res, 404, { error: 'unknown endpoint' });
          }
        } catch (e) {
          return store.json(res, 400, { error: e.message });
        }
      });
    }

    switch (u.pathname) {
      case '/api/health/samples': return store.json(res, 200, store.handleSamplesGet(u.searchParams));
      case '/api/health/sleep': return store.json(res, 200, store.handleSleepGet(u.searchParams));
      case '/api/health/totals': return store.json(res, 200, store.handleTotalsGet(u.searchParams));
      case '/api/health/workouts': return store.json(res, 200, store.handleWorkoutsGet(u.searchParams));
      case '/api/health/sleep_stages': return store.json(res, 200, store.handleSleepStagesGet(u.searchParams));
      case '/api/health/hrv': return store.json(res, 200, store.handleHrvGet(u.searchParams));
      case '/api/health/state': return store.json(res, 200, store.handleState(u.searchParams));
      case '/api/health/summary': return store.json(res, 200, store.handleSummary(u.searchParams));
      case '/api/health/analytics': {
        const dev = requestDevice(u.searchParams.get('device'));
        // Same predictor as /api/analytics/pmc so the two endpoints cannot
        // disagree about race times.
        return endurance
          .getPmcResponse(30, dev)
          .then((pmc) => {
            const f = (pmc.latest_day && pmc.latest_day.fitness) || {};
            return store.json(
              res,
              200,
              analytics.handleAnalytics(u.searchParams, {
                vdot: f.vdot_current,
                predictions: f.predictions_s || null,
              }),
            );
          })
          .catch(() =>
            store.json(res, 200, analytics.handleAnalytics(u.searchParams)),
          );
      }
      case '/api/health/export': {
        const out = store.handleExport(u.searchParams);
        if (out.error) return store.json(res, 400, out);
        res.writeHead(200, {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition':
            'attachment; filename="huaband-' + out.kind + '-' +
            out.device.replace(/[^A-Za-z0-9]/g, '') + '.csv"',
          'x-row-count': String(out.count),
        });
        return res.end(out.csv);
      }
      default: return store.json(res, 404, { error: 'unknown endpoint' });
    }
  }

  // ---------- sync command queue + run plans/schedules + events ----------
  if (u.pathname === '/api/workouts/list' && req.method === 'GET') {
    if (needsToken) return store.json(res, 401, { error: 'bad token' });
    const dev = requestDevice(u.searchParams.get('device'));
    const sport = u.searchParams.get('sport') || 'all';
    const limit = Math.min(Number(u.searchParams.get('limit') || 200), 500);
    return achievements
      .listWorkouts(dev, { sport, limit })
      .then((out) => store.json(res, 200, out))
      .catch((e) => store.json(res, 500, { error: e.message }));
  }

  if (u.pathname.startsWith('/api/sync/') ||
      (u.pathname.startsWith('/api/workouts/') &&
       u.pathname !== '/api/workouts/annotate' &&
       !u.pathname.startsWith('/api/workouts/fit/')) ||
      u.pathname === '/api/events' ||
      u.pathname.startsWith('/api/calendar') ||
      u.pathname.startsWith('/api/planner')) {
    if (needsToken) return store.json(res, 401, { error: 'bad token' });
    if (req.method === 'POST') {
      return store.readBody(req, (err, body) => {
        if (err) return store.json(res, 400, { error: err.message });
        try {
          switch (u.pathname) {
            case '/api/sync/queue': return store.json(res, 200, queue.handleQueuePost(body));
            case '/api/sync/ack': {
              // A completed sync can add workouts; drop the percentile memo.
              percentiles.invalidateReportCache(body.device || 'default');
              return store.json(res, 200, queue.handleAckPost(body));
            }
            case '/api/workouts/plans': return store.json(res, 200, queue.handlePlanPost(body));
            case '/api/workouts/schedule': return store.json(res, 200, queue.handleSchedulePost(body));
            case '/api/events': return store.json(res, 200, queue.handleEventPost(body));
            case '/api/planner/generate': {
              const dev = requestDevice(body.device || u.searchParams.get('device'));
              if (body.week_start != null && !G.isValidIsoDate(body.week_start)) {
                return store.json(res, 400, { error: 'week_start must be YYYY-MM-DD' });
              }
              return aiPlanner
                .generate(dev, { weekStart: body.week_start, force: body.force === true })
                .then((out) => store.json(res, 200, out))
                .catch((e) => store.json(res, 500, { error: e.message }));
            }
            case '/api/planner/session/done': {
              const dev = requestDevice(body.device || u.searchParams.get('device'));
              return store.json(res, 200, aiPlanner.setSessionDone(dev, body));
            }
            case '/api/planner/accept': {
              const dev = requestDevice(body.device || u.searchParams.get('device'));
              return store.json(res, 200, aiPlanner.accept(dev));
            }
            case '/api/planner/dismiss': {
              const dev = requestDevice(body.device || u.searchParams.get('device'));
              return store.json(res, 200, aiPlanner.dismiss(dev));
            }
            case '/api/planner/prefs': {
              const dev = requestDevice(body.device || u.searchParams.get('device'));
              if (
                body.prefs != null &&
                (typeof body.prefs !== 'object' || Array.isArray(body.prefs))
              ) {
                return store.json(res, 400, { error: 'prefs must be an object' });
              }
              return store.json(res, 200, { prefs: aiPlanner.savePrefs(dev, body.prefs || {}) });
            }
            case '/api/calendar/mark': {
              const date = String(body.date || '');
              if (!new RegExp('^[0-9]{4}-[0-9]{2}-[0-9]{2}$').test(date)) {
                return store.json(res, 400, { error: 'date must be YYYY-MM-DD' });
              }
              const mark = {
                date,
                ran: body.ran === true ? true : body.ran === false ? false : null,
                note: body.note != null ? String(body.note).slice(0, 500) : null,
                updatedAt: Math.floor(Date.now() / 1000),
              };
              store.append('calendar_marks', requestDevice(body.device), [mark]);
              return store.json(res, 200, { mark });
            }
            default: return store.json(res, 404, { error: 'unknown endpoint' });
          }
        } catch (e) {
          return store.json(res, 400, { error: e.message });
        }
      });
    }
    switch (u.pathname) {
      case '/api/sync/pending': return store.json(res, 200, queue.handlePendingGet(u.searchParams));
      case '/api/sync/list': return store.json(res, 200, queue.handleQueueListGet(u.searchParams));
      case '/api/workouts/plans': return store.json(res, 200, queue.handlePlansGet(u.searchParams));
      case '/api/workouts/schedule': return store.json(res, 200, queue.handleSchedulesGet(u.searchParams));
      case '/api/events': return store.json(res, 200, queue.handleEventsGet(u.searchParams));
      case '/api/planner/prefs': {
        const dev = requestDevice(u.searchParams.get('device'));
        return store.json(res, 200, { prefs: aiPlanner.prefsOf(dev) });
      }
      case '/api/planner/health': {
        return store.json(res, 200, aiPlanner.health());
      }
      case '/api/planner/latest': {
        const dev = requestDevice(u.searchParams.get('device'));
        return store.json(res, 200, { plan: aiPlanner.latestPlan(dev) });
      }
      case '/api/calendar': {
        const from = u.searchParams.get('from') || '';
        const to = u.searchParams.get('to') || '';
        // One payload builder for REST and MCP (device resolved inside).
        return calendarPayload
          .buildCalendar(u.searchParams.get('device'), from, to)
          .then((payload) => store.json(res, 200, payload))
          .catch((e) => store.json(res, 500, { error: e.message }));
      }
      default: return store.json(res, 404, { error: 'unknown endpoint' });
    }
  }

  // ---------- Endurance Science Engine v1 (PMC, Run Deep-Dive, Paces, Profile, Shoes) ----------
  if (u.pathname.startsWith('/api/analytics/') ||
      u.pathname === '/api/metrics/series' ||
      u.pathname.startsWith('/api/workouts/fit/') ||
      u.pathname === '/api/workouts/annotate' ||
      u.pathname === '/api/profile' ||
      u.pathname === '/api/shoes') {
    // Only device-scoped routes need the param; /api/profile and /api/shoes are
    // global, and forcing them to send one broke profile reads.
    // The app fetches a .fit without a device id; default resolution already
    // picks the single band bucket, so requiring the param only broke downloads.
    const deviceScoped =
      u.pathname.startsWith('/api/analytics/') ||
      u.pathname === '/api/metrics/series';
    if (deviceScoped && !u.searchParams.get('device')) {
      return store.json(res, 400, { error: 'device query param required' });
    }
    const device = u.searchParams.get('device') || 'default';

    if (u.pathname === '/api/metrics/series' && req.method === 'GET') {
      return store.json(res, 200, analytics.handleMetricSeries(u.searchParams));
    }
    if (u.pathname === '/api/analytics/overview' && req.method === 'GET') {
      const granularity = u.searchParams.get('granularity') || 'week';
      const range = u.searchParams.get('range') || '3M';
      const sport = u.searchParams.get('sport') || 'run';
      return achievements.getOverview({ granularity, range, sport, device })
        .then((out) => store.json(res, 200, out))
        .catch((e) => store.json(res, 500, { error: e.message }));
    }
    if (u.pathname === '/api/analytics/records' && req.method === 'GET') {
      return achievements.getTopRecords(device)
        .then((out) => store.json(res, 200, out))
        .catch((e) => store.json(res, 500, { error: e.message }));
    }
    if (u.pathname === '/api/analytics/achievements' && req.method === 'GET') {
      return achievements.buildAchievements(device)
        .then((out) => store.json(res, 200, out))
        .catch((e) => store.json(res, 500, { error: e.message }));
    }
    if (u.pathname === '/api/analytics/risk' && req.method === 'GET') {
      return endurance
        .buildDailyRollup(device)
        .then((rollup) => endurance.buildWorkoutIndex(device).then((idx) => ({ rollup, idx })))
        .then(({ rollup, idx }) => {
          const anns = endurance.getAnnotations().annotations;
          const days = rollup.days.map((d) => {
            const runs = [];
            let race = false;
            for (const wid of d.workout_ids || []) {
              const w = idx.workouts[wid];
              if (!w || w.sport_family !== 'run') continue;
              if ((w.summary.distance_m || 0) > 0) runs.push(w.summary.distance_m);
              if (anns[wid]?.is_race_effort) race = true;
            }
            return { ...d, run_distances_m: runs, is_race_effort: race };
          });
          const latestAnn = Object.values(anns)
            .filter((a) => a.soreness != null || a.pain_site)
            .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
          const prof = endurance.getProfile();
          return store.json(
            res,
            200,
            risk.computeRisk(days, {
              goal: prof.goals?.target_race_date
                ? { date: prof.goals.target_race_date }
                : null,
              lt1_hr_bpm: prof.hr?.lt1_hr_bpm ?? null,
              soreness: latestAnn?.soreness ?? null,
              pain_site: latestAnn?.pain_site ?? null,
              injury: null,
            })
          );
        })
        .catch((e) => store.json(res, 500, { error: e.message }));
    }
    if (u.pathname === '/api/analytics/pmc' && req.method === 'GET') {
      const days = Number(u.searchParams.get('days') || 90);
      return endurance.getPmcResponse(days, device)
        .then((out) => store.json(res, 200, out))
        .catch((e) => store.json(res, 500, { error: e.message }));
    }
    if (u.pathname === '/api/analytics/percentiles' && req.method === 'GET') {
      // Memoised per device for 5 minutes; workout/sync writes invalidate and
      // warm it again, so the app sees a filled card instead of a spinner.
      return percentiles
        .cachedReport(device, () => buildPercentileReport(device))
        .then((report) => store.json(res, 200, report))
        .catch((e) => store.json(res, 500, { error: e.message }));
    }
    if (u.pathname.startsWith('/api/analytics/run/') && req.method === 'GET') {
      const id = decodeURIComponent(u.pathname.slice('/api/analytics/run/'.length));
      const force = u.searchParams.get('force') === '1';
      return endurance.analyzeRun(id, { force, device })
        .then((out) => out ? store.json(res, 200, out) : store.json(res, 404, { error: 'run not found' }))
        .catch((e) => store.json(res, 500, { error: e.message }));
    }
    if (u.pathname === '/api/analytics/paces' && req.method === 'GET') {
      const tempC = u.searchParams.has('temp_c') ? Number(u.searchParams.get('temp_c')) : null;
      const rhPct = u.searchParams.has('rh_pct') ? Number(u.searchParams.get('rh_pct')) : null;
      return endurance.getPmcResponse(7, device)
        .then((pmc) => {
          const vdot = pmc.latest_day?.fitness?.vdot_current || endurance.getProfile().vdot.current_vdot || 30.8;
          return store.json(res, 200, science.vdotTrainingPaces(vdot, tempC, rhPct));
        })
        .catch((e) => store.json(res, 500, { error: e.message }));
    }
    if (u.pathname.startsWith('/api/workouts/fit/') && req.method === 'GET') {
      const cid = decodeURIComponent(u.pathname.slice('/api/workouts/fit/'.length));
      if (u.searchParams.get('meta') === '1') {
        return stravaPusher
          .buildWorkoutFitPayload(cid, device)
          .then(({ fitArgs, entry }) => {
            const recs = fitArgs.records || [];
            const hrs = recs.map((r) => Number(r.hr)).filter((v) => v > 0);
            const cad = recs.map((r) => Number(r.cadenceSpm)).filter((v) => v > 0);
            const gps = recs.filter((r) => r.lat != null && r.lon != null).length;
            return store.json(res, 200, {
              canonical_id: cid,
              date: entry.local_date || null,
              bytes: require('./fit-encoder.js').encodeWorkoutFit(fitArgs).length,
              gps_pts: gps,
              hr_pts: hrs.length,
              avg_hr: hrs.length
                ? Math.round((hrs.reduce((a, b) => a + b, 0) / hrs.length) * 10) / 10
                : null,
              avg_cadence_spm: cad.length
                ? Math.round((cad.reduce((a, b) => a + b, 0) / cad.length) * 10) / 10
                : null,
              duration_s: fitArgs.movingS,
              distance_km: Math.round((Number(fitArgs.distanceM) || 0) / 100) / 10,
            });
          })
          .catch((e) => store.json(res, 404, { error: e.message }));
      }
      return stravaPusher.buildWorkoutFit(cid, device)
        .then((buf) => {
          const safe = cid.replace(/[^A-Za-z0-9._-]/g, '_');
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': buf.length,
            'content-disposition': `attachment; filename="huaband-${safe}.fit"`,
            'x-fit-bytes': String(buf.length),
          });
          res.end(buf);
        })
        .catch((e) => store.json(res, 404, { error: e.message }));
    }
    if (u.pathname === '/api/workouts/annotate' && req.method === 'POST') {
      return store.readBody(req, (err, body) => {
        if (err) return store.json(res, 400, { error: err.message });
        try {
          const annotation = endurance.saveAnnotation(body || {});
          const cid = String(body.canonical_id);
          return endurance.analyzeRun(cid, { force: true, device })
            .then((recomp) => store.json(res, 200, {
              ok: true,
              canonical_id: cid,
              annotation,
              recomputed_summary: recomp?.analytics?.summary || null,
            }))
            .catch((e) => store.json(res, 500, { error: e.message }));
        } catch (e) {
          return store.json(res, 400, { error: e.message });
        }
      });
    }
    if (u.pathname === '/api/profile' && req.method === 'GET') {
      return store.json(res, 200, endurance.getProfile());
    }
    if (u.pathname === '/api/profile' && (req.method === 'PATCH' || req.method === 'POST')) {
      return store.readBody(req, (err, body) => {
        if (err) return store.json(res, 400, { error: err.message });
        try {
          const updated = endurance.patchProfile(body || {});
          return store.json(res, 200, updated);
        } catch (e) {
          return store.json(res, 400, { error: e.message });
        }
      });
    }
    if (u.pathname === '/api/shoes' && req.method === 'GET') {
      return endurance.getShoesWithMileage(device)
        .then((out) => store.json(res, 200, out))
        .catch((e) => store.json(res, 500, { error: e.message }));
    }
  }

  // ---------- Strava historical sport data (PostgreSQL + JSON fallback) ----------
  if (u.pathname.startsWith('/api/strava/')) {
    if (needsToken) return store.json(res, 401, { error: 'bad token' });
    if (u.pathname === '/api/strava/stats' && req.method === 'GET') {
      return strava.getStats()
        .then((out) => store.json(res, 200, out))
        .catch((e) => store.json(res, 500, { error: e.message }));
    }
    if (u.pathname === '/api/strava/activities' && req.method === 'GET') {
      return strava.getActivities(u.searchParams)
        .then((out) => store.json(res, 200, out))
        .catch((e) => store.json(res, 500, { error: e.message }));
    }
    if (u.pathname.startsWith('/api/strava/activities/') && req.method === 'GET') {
      const id = decodeURIComponent(u.pathname.slice('/api/strava/activities/'.length));
      return strava.getActivityDetail(id)
        .then((out) => out ? store.json(res, 200, out) : store.json(res, 404, { error: 'not found' }))
        .catch((e) => store.json(res, 500, { error: e.message }));
    }
    if (u.pathname === '/api/strava/session' && req.method === 'POST') {
      return store.readBody(req, (err, body) => {
        if (err) return store.json(res, 400, { error: err.message });
        const raw = body && (body.cookie || body.session);
        if (!raw) return store.json(res, 400, { error: 'cookie required' });
        const w = require('./strava-web-upload').writeSessionCookie(raw);
        if (!w.ok) return store.json(res, 400, w);
        log('strava session cookie updated (' + w.bytes + ' chars)');
        return store.json(res, 200, {
          ok: true,
          path: w.path,
          note: 'Next sync (or POST /api/strava/fit-queue) uploads with it.',
        });
      });
    }
    if (u.pathname === '/api/strava/fit-queue' && req.method === 'GET') {
      return store.json(res, 200, fitQueue.snapshot());
    }
    if (u.pathname === '/api/strava/fit-queue' && req.method === 'POST') {
      return store.readBody(req, (err, body) => {
        if (err) return store.json(res, 400, { error: err.message });
        const cids = (body && (body.cids || (body.cid ? [body.cid] : []))) || [];
        if (!cids.length) return store.json(res, 400, { error: 'cid or cids required' });
        const dev = (body && body.device) || 'D8:CC:98:E7:18:77';
        const queued = fitQueue.enqueue(cids.map((cid) => ({ cid, device: dev })), dev, { maxAgeDays: 0 });
        fitQueue
          .drain({ alert: require('./strava-watch').postTelegram, buildFit: (cid) => stravaPusher.buildWorkoutFit(cid, dev) })
          .then((r) => store.json(res, 200, { queued, result: r }))
          .catch((e) => store.json(res, 500, { error: e.message }));
      });
    }
    if (u.pathname === '/api/strava/watch' && req.method === 'GET') {
      const watchState = require('./strava-watch')._readState();
      return store.json(res, 200, {
        ...watchState,
        telegram: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
        interval_min: Number(process.env.STRAVA_WATCH_INTERVAL_MIN || 0),
        auto_push: process.env.STRAVA_AUTO_PUSH === '1',
      });
    }
    if (u.pathname === '/api/strava/status' && req.method === 'GET') {
      return stravaPusher.getStatus()
        .then((out) => store.json(res, 200, out))
        .catch((e) => store.json(res, 500, { error: e.message }));
    }
    if (u.pathname === '/api/strava/authorize-url' && req.method === 'GET') {
      const redirect = u.searchParams.get('redirect_uri') || undefined;
      const url = stravaPusher.buildAuthorizeUrl(redirect);
      const warnings = [];
      if (!redirect && !process.env.STRAVA_REDIRECT_URI) {
        warnings.push(
          'STRAVA_REDIRECT_URI is unset, so redirect_uri is empty and Strava will reject this URL. ' +
          'Pass ?redirect_uri=<the exact callback registered on your Strava app> or set the env var.'
        );
      }
      return store.json(res, 200, {
        url,
        required_scope: 'read,profile:read_all,activity:read_all,activity:write',
        warnings,
        note: 'Open this URL, approve all four scopes, then exchange the code and replace the strava_tokens row.',
      });
    }
    if (u.pathname === '/api/strava/auto-push' && req.method === 'GET') {
      return store.json(res, 200, {
        enabled: stravaPusher.autoPushEnabled(),
        max_age_days: stravaPusher.autoPushMaxAgeDays(),
      });
    }
    if (u.pathname.startsWith('/api/strava/push/') && req.method === 'POST') {
      const cid = decodeURIComponent(u.pathname.slice('/api/strava/push/'.length));
      const device = u.searchParams.get('device') || 'default';
      return stravaPusher.pushWorkout(cid, device)
        .then((out) => store.json(res, 200, out))
        .catch((e) => store.json(res, e.code === 'MISSING_WRITE_SCOPE' ? 403 : 500, {
          ok: false,
          error: e.message,
          needs_write_scope: e.code === 'MISSING_WRITE_SCOPE',
        }));
    }
    if (u.pathname === '/api/strava/sync' && req.method === 'POST') {
      return strava.triggerSync()
        .then((out) => store.json(res, out.ok ? 200 : 500, out))
        .catch((e) => store.json(res, 500, { error: e.message }));
    }
    return store.json(res, 404, { error: 'unknown strava endpoint' });
  }

  // ---------- watchfaces (.hwt library + maker) ----------
  if (u.pathname === '/api/watchfaces/create' && req.method === 'POST') {
    if (needsToken) return store.json(res, 401, { error: 'bad token' });
    const device = u.searchParams.get('device') || 'default';
    return store.readBody(req, async (err, body) => {
      if (err) return store.json(res, 400, { error: err.message });
      try {
        const opts = Object.assign({}, body || {});
        // The server is the only source of truth for baked numbers. Anything the
        // client sends is ignored so a face can never display invented vitals.
        const readiness = (() => {
          try {
            const an = analytics.handleAnalytics(new URLSearchParams({ device }));
            return an?.readiness ?? null;
          } catch (_) {
            return null;
          }
        })();
        const hrPick = (() => {
          // Measured HR only. Prefer the last 24 h; fall back to 7 d and say so,
          // so a baked number is never silently mislabelled.
          try {
            const now = Math.floor(Date.now() / 1000);
            const all = store
              .readAll('samples', device)
              .filter((r) => r.hr > 0);
            const mean = (rows) =>
              rows.length
                ? Math.round(rows.reduce((a, b) => a + b.hr, 0) / rows.length)
                : null;
            const day = all.filter((r) => r.ts >= now - 86400);
            if (day.length) return { value: mean(day), window: '24h' };
            const week = all.filter((r) => r.ts >= now - 7 * 86400);
            if (week.length) return { value: mean(week), window: '7d' };
            return { value: null, window: 'none' };
          } catch (_) {
            return { value: null, window: 'none' };
          }
        })();
        const avgHr = hrPick.value;

        const todayKcal = (() => {
          try {
            // Day keys come from the phone's local date, so match on recency
            // rather than comparing against the server's UTC date string.
            const rows = store
              .readAll('totals', device)
              .filter((r) => typeof r.day === 'string' && r.calories > 0)
              .sort((a, b) => (a.day < b.day ? -1 : 1));
            if (!rows.length) return null;
            const last = rows[rows.length - 1];
            const ageDays = (Date.now() - Date.parse(`${last.day}T00:00:00Z`)) / 86400000;
            if (!(ageDays >= -1 && ageDays <= 1.5)) return null;
            return Math.round(last.calories);
          } catch (_) {
            return null;
          }
        })();

        const pmc = await endurance
          .getPmcResponse(7, device)
          .then((p) => p?.latest_day?.pmc ?? null)
          .catch(() => null);

        opts.readiness = readiness?.score ?? null;
        opts.readinessLabel = readiness?.label ?? null;
        opts.avgHr = avgHr;
        opts.calories = todayKcal;
        opts.ctl = pmc?.run_ctl ?? null;
        opts.tsb = pmc?.run_tsb ?? null;

        const out = wfMaker.createWatchface(opts);
        return store.json(res, 200, {
          fileName: out.fileName,
          size: out.size,
          baked: {
            readiness: opts.readiness,
            readinessLabel: opts.readinessLabel,
            avgHr: opts.avgHr,
            calories: opts.calories,
            ctl: opts.ctl,
            tsb: opts.tsb,
          },
          sources: {
            readiness: readiness ? 'health/samples+sleep+spo2' : 'insufficient-telemetry',
            avgHr: avgHr != null ? `samples:${hrPick.window}` : 'no-measured-hr',
            calories: todayKcal != null ? 'totals:latest-day' : 'no-recent-totals',
            ctl: pmc?.run_ctl != null ? 'endurance:pmc' : 'no-rollup',
          },
        });
      } catch (e) {
        return store.json(res, 400, { error: e.message });
      }
    });
  }
  if (u.pathname === '/api/watchfaces' && req.method === 'GET') {
    return store.json(res, 200, { watchfaces: wfMaker.listWatchfaces() });
  }
  if (u.pathname.startsWith('/api/watchfaces/') && req.method === 'GET') {
    const name = decodeURIComponent(u.pathname.slice('/api/watchfaces/'.length));
    const buf = wfMaker.readWatchface(name);
    if (!buf) return store.json(res, 404, { error: 'not found' });
    // A .hwt is a container: the band needs the inner watchface.bin payload.
    // Peel it here so a Theme Studio export installs without manual unzipping.
    const unpacked = hwtUnpack.unpackHwt(buf);
    if (!unpacked) {
      return store.json(res, 422, {
        error: 'no watchface payload inside',
        steps: hwtUnpack.readZip(buf) ? undefined : ['not a zip'],
      });
    }
    const out = unpacked.payload;
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': out.length,
      'x-huaband-payload-bytes': String(out.length),
      'x-huaband-container-bytes': String(buf.length),
      'x-huaband-unpack': unpacked.steps.join(' > '),
    });
    return res.end(out);
  }

  if (u.pathname === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true,
      port: PORT,
      encrypted_at_rest: store.encrypted,
      cached: !!cache.buf,
      cachedBytes: cache.buf ? cache.buf.length : 0,
      ageSeconds: cache.buf ? Math.round((Date.now() - cache.at) / 1000) : null,
      source: cache.source,
      configured: { ntrip: !!NTRIP_URL, http: !!AGNSS_HTTP, file: !!AGNSS_FILE },
    }, null, 2));
  }

  if (u.pathname === '/api/pgnss/list' && req.method === 'GET') {
    const dir = require('path').join(__dirname, 'pgnss');
    const order = [
      'HW_PGNSS_GLONASS',
      'HW_PGNSS_GPS',
      'HW_PGNSS_BDS',
      'HW_PGNSS_GALILEO',
      'HW_PGNSS_QZS',
      'HW_PGNSS_EXTRA',
    ];
    const win = pgnssWindow(dir);
    // An expired window returns no files, so the app answers 1F/03 01=05 and
    // the band falls back to the live RTCM 3.3 upload instead of trusting dead
    // predicted ephemeris for 7 days.
    const files = win.expired
      ? []
      : order.filter((n) => fs.existsSync(require('path').join(dir, `${n}.bin`)));
    return store.json(res, 200, {
      files,
      expired: Boolean(win.expired),
      window: win.from ? { from: win.from, to: win.to } : null,
      reason: win.expired ? (win.reason || 'index window passed') : null,
    });
  }

  if (u.pathname.startsWith('/api/pgnss/') && req.method === 'GET') {
    const name = decodeURIComponent(u.pathname.slice('/api/pgnss/'.length)).replace(/[^A-Za-z0-9_]/g, '');
    const fp = require('path').join(__dirname, 'pgnss', `${name}.bin`);
    if (!fs.existsSync(fp)) return store.json(res, 404, { error: 'pgnss file not found' });
    const win = pgnssWindow(require('path').join(__dirname, 'pgnss'));
    if (win.expired) {
      return store.json(res, 409, {
        error: 'pgnss window expired',
        window: win.from ? { from: win.from, to: win.to } : null,
      });
    }
    const buf = fs.readFileSync(fp);
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': buf.length,
    });
    return res.end(buf);
  }

  if (u.pathname === '/api/agnss/rtcm33') {
    return getAgnss((err, buf, source) => {
      if (err || !buf) {
        res.writeHead(503, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: String(err && err.message || 'unavailable') }));
      }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': buf.length,
        'x-agnss-source': source,
        'x-agnss-sha256': crypto.createHash('sha256').update(buf).digest('hex').toUpperCase(),
      });
      res.end(buf);
    });
  }

  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('hua-node: try /api/health or /api/agnss/rtcm33\n');
});

try {
  const rs = store.resealAll();
  if (rs.lines) log(`resealed ${rs.lines} plaintext line(s) in ${rs.files} file(s)`);
} catch (e) {
  log('reseal skipped:', e.message);
}

const STRAVA_WATCH_MIN = Number(process.env.STRAVA_WATCH_INTERVAL_MIN || 0);
if (STRAVA_WATCH_MIN > 0) {
  require('./strava-watch').start({ intervalMs: STRAVA_WATCH_MIN * 60000 });
}
// Weekly planner cron: Sunday 12:00 Asia/Kuala_Lumpur, idempotent per week.
log(`planner scheduler registered: next Sunday 12:00 MYT (${aiPlanner.health().next_tick_at})`);
setInterval(() => {
  try {
    const devices = [...new Set(store
      .readJsonlForDevices('workouts')
      .map((r) => r.device))];
    aiPlanner.cronTick(devices);
  } catch (e) {
    log('planner cron skipped:', e.message);
  }
}, 10 * 60 * 1000);

server.listen(PORT, () => {
  log(`hua-node listening on :${PORT}`);
  log(`  AGNSS_RINEX=${RINEX_MODE} (base ${RINEX_BASE}, max ${RINEX_MAX_BYTES} B)`);
  log(`  NTRIP_URL=${NTRIP_URL || '(unset)'}`);
  log(`  AGNSS_HTTP=${AGNSS_HTTP || '(unset)'}`);
  log(`  AGNSS_FILE=${AGNSS_FILE || '(unset)'}`);
  log(`  HuaBand -> http://<this-host>:${PORT}/api/agnss/rtcm33`);
});
