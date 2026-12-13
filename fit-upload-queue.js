/**
 * Band workout -> Strava, unattended, via the cached browser session.
 *
 * On ingest of a new workout the queue builds a .fit, hands it to
 * strava-web-upload.js (Playwright, session from ~/.strava-cookie), then deletes
 * the staged file. Nothing but the queue directory is written to disk, and a
 * duplicate (Strava already has the run) cleans up the same way.
 *
 * Deterministic code: no model, no scheduler service. The only env switches are
 *   STRAVA_FIT_UPLOAD=1      enable (default off)
 *   STRAVA_FIT_DIR           staging dir (default <tmp>/hua-fit-queue)
 *   STRAVA_FIT_MIN_GAP_S     pause between uploads (default 45)
 *   STRAVA_FIT_MAX_ATTEMPTS  give up and delete after N failures (default 3)
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STAGE = process.env.STRAVA_FIT_DIR || path.join(os.tmpdir(), 'hua-fit-queue');
const LOG_PATH = path.join(DATA_DIR, 'meta', 'fit_upload_log.json');
const UPLOADER = path.join(__dirname, 'strava-web-upload.js');

const MAX_LOG = 50;

function enabled() {
  return process.env.STRAVA_FIT_UPLOAD === '1';
}

function minGapMs() {
  const n = Number(process.env.STRAVA_FIT_MIN_GAP_S);
  return (Number.isFinite(n) && n >= 0 ? n : 45) * 1000;
}

function maxAttempts() {
  const n = Number(process.env.STRAVA_FIT_MAX_ATTEMPTS);
  return Number.isFinite(n) && n > 0 ? n : 3;
}

const state = {
  queue: [], // { cid, device, attempts, staged, enqueuedAt }
  running: null,
  draining: false,
  lastOutcome: null,
  lastRunAt: 0,
  log: [],
};

function readLog() {
  try {
    return JSON.parse(fs.readFileSync(LOG_PATH, 'utf8'));
  } catch (_) {
    return { entries: [] };
  }
}

function appendLog(entry) {
  try {
    fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
    const cur = readLog();
    cur.entries = [...(cur.entries || []), entry].slice(-MAX_LOG);
    const tmp = `${LOG_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cur, null, 2) + '\n');
    fs.renameSync(tmp, LOG_PATH);
  } catch (_) {}
  state.log = [...state.log, entry].slice(-MAX_LOG);
}

function snapshot() {
  return {
    enabled: enabled(),
    stage: STAGE,
    queued: state.queue.map((q) => q.cid),
    running: state.running ? state.running.cid : null,
    lastRunAt: state.lastRunAt,
    lastOutcome: state.lastOutcome,
    pendingFiles: (() => {
      try {
        return fs.readdirSync(STAGE);
      } catch (_) {
        return [];
      }
    })(),
    recent: (readLog().entries || []).slice(-10),
  };
}

function stageFile(cid) {
  fs.mkdirSync(STAGE, { recursive: true });
  const safe = String(cid).replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(STAGE, `${safe}.fit`);
}

/** Runs the Playwright uploader and returns { code, json }. */
function runUploader(file, timeoutMs = 240000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [UPLOADER, file], {
      cwd: __dirname,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch (_) {}
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => {
      clearTimeout(timer);
      let json = null;
      try {
        json = JSON.parse(out.trim());
      } catch (_) {}
      resolve({ code, json, stderr: err.slice(-400) });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, json: null, stderr: e.message });
    });
  });
}

function unlink(file) {
  try {
    fs.unlinkSync(file);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Process the queue, one upload at a time, with a gap between runs.
 * deps lets tests drive it without a browser: buildFit(cid) -> Buffer,
 * runFile(file) -> { code, json }, alert(text) -> Promise.
 */
async function drain({
  buildFit,
  runFile = runUploader,
  alert,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  if (state.draining) return state.lastOutcome;
  if (!enabled()) {
    state.lastOutcome = { skipped: 'disabled' };
    return state.lastOutcome;
  }
  if (!buildFit) throw new Error('drain needs buildFit(cid)');

  state.draining = true;
  try {
    while (state.queue.length) {
      const job = state.queue[0];
      const gap = minGapMs() - (Date.now() - state.lastRunAt);
      if (state.lastRunAt && gap > 0) await sleep(gap);

      state.running = job;
      let file = job.staged;
      let result = { code: null, json: null };
      try {
        if (!file) {
          const buf = await buildFit(job.cid);
          if (!buf || !buf.length) throw new Error('empty .fit');
          file = stageFile(job.cid);
          fs.writeFileSync(file, buf);
          job.staged = file;
        }
        result = await runFile(file);
      } catch (e) {
        result = { code: -2, json: null, stderr: e.message };
      }
      state.running = null;
      state.lastRunAt = Date.now();
      job.attempts += 1;

      const code = result.code;
      const json = result.json || {};
      const outcome =
        code === 0
          ? 'saved'
          : code === 3
            ? 'duplicate'
            : code === 2
              ? 'login_required'
              : code === 4
                ? 'stayed_on_upload'
                : 'error';

      // Saved, duplicate, or out of attempts: the staged file has no future.
      const terminal =
        outcome === 'saved' ||
        outcome === 'duplicate' ||
        job.attempts >= maxAttempts();
      if (terminal && file) unlink(file);
      if (outcome === 'login_required' && file) unlink(file);

      const entry = {
        at: new Date().toISOString(),
        cid: job.cid,
        device: job.device,
        outcome,
        activityId: json.activityId || null,
        attempts: job.attempts,
        fileRemoved: terminal || outcome === 'login_required',
        detail: json.reason || json.state || result.stderr || null,
      };
      appendLog(entry);
      state.lastOutcome = entry;

      if (outcome === 'login_required') {
        // Session died: stop, keep nothing staged, tell once. The next ingest
        // re-queues; a fresh cookie fixes it.
        state.queue.shift();
        if (alert) {
          await alert(
            'HuaBand · Strava web session expired\n' +
              'Strava answered the upload with its login page, so the cached\n' +
              'cookie no longer works. Paste a fresh _strava4_session cookie:\n' +
              '  POST /api/strava/session  {"cookie":"<value>"}   (x-huaband-token)\n' +
              '  or on itsmini: umask 077; printf %s "<value>" > ~/.strava-cookie\n' +
              'Then: POST /api/strava/fit-queue {"cid":"<run id>"}'
          );
        }
        break;
      }

      if (terminal) state.queue.shift();
      else await sleep(1500);
    }
    return state.lastOutcome;
  } finally {
    state.draining = false;
  }
}

/** Queue band workouts that carry a GPS track. */
function enqueue(items, device = 'default', { maxAgeDays = 7 } = {}) {
  if (!enabled()) return { queued: 0, enabled: false };
  const nowS = Math.floor(Date.now() / 1000);
  let added = 0;
  for (const it of items || []) {
    // Explicit id (manual re-queue) bypasses the time-based gate: the caller
    // already named the run it wants.
    if (it.cid) {
      if (state.queue.some((q) => q.cid === it.cid)) continue;
      if (state.running && state.running.cid === it.cid) continue;
      state.queue.push({ cid: it.cid, device, attempts: 0, staged: null, enqueuedAt: Date.now() });
      added++;
      continue;
    }
    const startS = Number(it.startTime || 0);
    if (!startS) continue;
    // Trackless runs are still real activities (treadmill/indoor): keep them,
    // the FIT builder synthesises records from HR + summary when there is no GPS.
    if (maxAgeDays > 0 && nowS - startS > maxAgeDays * 86400) continue;
    const cid = `band_${startS}`;
    if (state.queue.some((q) => q.cid === cid)) continue;
    if (state.running && state.running.cid === cid) continue;
    state.queue.push({ cid, device, attempts: 0, staged: null, enqueuedAt: Date.now() });
    added++;
  }
  return { queued: added, enabled: true };
}

function reset() {
  state.queue.length = 0;
  state.running = null;
  state.draining = false;
  state.lastOutcome = null;
  state.lastRunAt = 0;
  state.log = [];
}

module.exports = {
  enabled,
  enqueue,
  drain,
  snapshot,
  reset,
  runUploader,
  stageFile,
  _state: state,
};
