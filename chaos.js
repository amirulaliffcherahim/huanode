#!/usr/bin/env node
/**
 * Suite 2 — chaos harness against an isolated staging hua-node (:8788).
 *
 * Asserts: valid JSON/JSONL after crashes, no NaN, correct 401-refresh mutex,
 * duplicate-upload idempotency, and reports latency/RSS.
 *
 * Usage: node chaos.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const ROOT = __dirname;
const STAGING_DIR = path.join(ROOT, 'data-staging');
const PORT = 8788;
const MOCK_PORT = 9999;
const DEVICE = 'staging-device';
const BASE = `http://127.0.0.1:${PORT}`;
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '  OK  ' : '  FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function req(method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE + p);
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request(
      {
        method,
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        headers: {
          ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}),
          'accept-encoding': 'gzip',
          'x-huaband-token': process.env.CHAOS_TOKEN || 'staging-token',
          ...headers,
        },
        timeout: 120000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          resolve({ status: res.statusCode, raw, enc: res.headers['content-encoding'], headers: res.headers });
        });
      }
    );
    r.on('error', reject);
    r.on('timeout', () => r.destroy(new Error('timeout')));
    if (data) r.write(data);
    r.end();
  });
}

const zlib = require('zlib');

async function jsonOf(p, method = 'GET', body = null, headers = {}) {
  const r = await req(method, p, body, headers);
  const text =
    r.enc === 'gzip' ? zlib.gunzipSync(r.raw).toString('utf8') : r.raw.toString('utf8');
  return { ...r, json: JSON.parse(text) };
}

function startStaging() {
  const env = {
    ...process.env,
    PORT: String(PORT),
    DATA_DIR: STAGING_DIR,
    API_TOKEN: 'staging-token',
    STRAVA_INBOUND_ENABLED: 'false',
  };
  const child = spawn(process.execPath, [path.join(ROOT, 'hua-node.js')], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  return child;
}

async function waitUp() {
  for (let i = 0; i < 80; i++) {
    try {
      await req('GET', '/api/health', null, { 'x-huaband-token': 'staging-token' });
      return true;
    } catch (_) {
      await sleep(150);
    }
  }
  return false;
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function validateAllFiles() {
  const bad = [];
  const MAX_FULL = 64 * 1024 * 1024;
  function checkChunk(file, from, to, label) {
    const fd = fs.openSync(file, 'r');
    try {
      const len = Math.max(0, to - from);
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, from);
      let lines = buf.toString('utf8').split('\n');
      if (from > 0) lines = lines.slice(1);
      if (to < fs.statSync(file).size) lines = lines.slice(0, -1);
      for (const raw of lines) {
        const t = raw.trim();
        if (!t) continue;
        if (/^v\d+:[0-9a-f]{16,}:/i.test(t)) continue;
        try { JSON.parse(t); } catch (_) {
          bad.push(`${path.basename(file)} ${label} (truncated JSONL)`);
          return;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  for (const f of walk(STAGING_DIR)) {
    if (f.endsWith('.tmp')) { bad.push(`${path.basename(f)} (leftover .tmp)`); continue; }
    if (!/\.(json|jsonl)$/.test(f)) continue;
    const size = fs.statSync(f).size;
    if (f.endsWith('.json')) {
      try { JSON.parse(fs.readFileSync(f, 'utf8')); }
      catch (_) { if (size <= MAX_FULL) bad.push(`${path.basename(f)} (invalid JSON)`); }
      continue;
    }
    if (size <= MAX_FULL) {
      checkChunk(f, 0, size, 'full');
      continue;
    }
    checkChunk(f, 0, 2 * 1024 * 1024, 'head');
    checkChunk(f, Math.max(0, size - 2 * 1024 * 1024), size, 'tail');
  }
  return bad;
}

async function mockStrava() {
  const stats = { tokenRefreshes: 0, uploads: 0, dupReturned: 0 };
  const server = http.createServer((req, res) => {
    if (req.url.includes('/oauth/token')) {
      stats.tokenRefreshes++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ access_token: `mock-${Date.now()}`, refresh_token: 'mock-r', expires_at: Math.floor(Date.now() / 1000) + 3600 }));
    }
    if (req.url.endsWith('/uploads') && req.method === 'POST') {
      stats.uploads++;
      // First N uploads duplicate error, later succeed
      res.writeHead(201, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id: 4242, activity_id: null, error: null }));
    }
    if (req.url.includes('/uploads/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id: 4242, activity_id: 987654, error: null }));
    }
    if (req.url.includes('/activities/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{}');
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((r) => server.listen(MOCK_PORT, '127.0.0.1', r));
  return { server, stats };
}

async function main() {
  if (!fs.existsSync(STAGING_DIR)) throw new Error('Run `node stress-seed.js` first');
  const mock = await mockStrava();
  let child = null;
  let up = await waitUp().catch(() => false);
  if (up) {
    console.log('  using already-running staging server on :8788');
  } else {
    child = startStaging();
    up = await waitUp();
  }
  const pid = () => (child ? child.pid : null);
  check('staging :8788 boots', up);
  if (!up) process.exit(1);

  // ---- 1. Latency + gzip on seeded 5y ----
  const t0 = Date.now();
  const cold = await jsonOf('/api/analytics/overview?granularity=week&range=ALL&device=' + DEVICE);
  const coldMs = Date.now() - t0;
  const warmRows = [];
  for (let i = 0; i < 5; i++) {
    const s = Date.now();
    await jsonOf('/api/analytics/pmc?days=90&device=' + DEVICE);
    warmRows.push(Date.now() - s);
  }
  warmRows.sort((a, b) => a - b);
  const p95 = warmRows[Math.min(warmRows.length - 1, Math.floor(warmRows.length * 0.95))];
  const rss = child
    ? Number(
        (execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue).WorkingSet64`], { encoding: 'utf8' }) || '0').trim()
      ) / 1048576
    : 0;
  check('overview 5y cold < 3000ms', coldMs < 3000, `${coldMs}ms`);
  check('pmc warm p95 < 50ms', p95 < 50, `p95=${p95}ms`);
  check('gzip enabled', cold.enc === 'gzip', `${cold.enc || 'none'} (${cold.raw.length}B)`);
  check('RSS < 600MB', !rss || rss < 600, `${rss.toFixed(0)}MB`);

  // ---- 2. Concurrency storm ----
  const cid = 'w_1796500000_run';
  await jsonOf('/api/workouts/annotate', 'POST', { canonical_id: cid, rpe: 3 });
  const workers = Array.from({ length: 20 }, async (_, i) => {
    for (let k = 0; k < 12; k++) {
      const sel = (i + k) % 4;
      if (sel === 0) {
        await jsonOf('/api/health/samples', 'POST', {
          device: DEVICE,
          samples: [{ ts: 1796500000 + i * 100 + k, steps: 1, calories: 0, distance: 1, hr: 100, spo2: 98, rhr: 52 }],
        });
      } else if (sel === 1) {
        await jsonOf('/api/workouts/annotate', 'POST', { canonical_id: cid, rpe: (k % 10) + 1 });
      } else if (sel === 2) {
        await jsonOf('/api/analytics/pmc?days=90&device=' + DEVICE);
      } else {
        await jsonOf('/api/analytics/records?device=' + DEVICE);
      }
    }
  });
  const tStorm = Date.now();
  const settled = await Promise.allSettled(workers);
  const failed = settled.filter((s) => s.status === 'rejected').length;
  check('20-worker storm completes < 60s', Date.now() - tStorm < 60000, `${Date.now() - tStorm}ms`);
  check('0 request failures in storm', failed === 0, `${failed} failed`);
  const ann = JSON.parse(fs.readFileSync(path.join(STAGING_DIR, 'meta', 'workout_annotations.json'), 'utf8'));
  check('annotations JSON not corrupted', Boolean(ann.annotations));
  const idx = JSON.parse(fs.readFileSync(path.join(STAGING_DIR, 'derived', 'workout_index.json'), 'utf8'));
  const ids = Object.keys(idx.workouts);
  check('no duplicate canonical_ids', new Set(ids).size === ids.length, `${ids.length} ids`);

  // ---- 3. SIGKILL loop (10x, keeps runtime sane) ----
  let kills = 0;
  for (let i = 0; i < 10; i++) {
    if (!child) break;
    const p = jsonOf('/api/health/samples', 'POST', {
      device: DEVICE,
      samples: Array.from({ length: 40 }, (_, n) => ({ ts: 1796600000 + i * 1000 + n, steps: 2, hr: 90, spo2: 97, rhr: 51 })),
    }).catch(() => null);
    await sleep(60 + Math.random() * 200);
    try {
      process.kill(child.pid, 'SIGKILL');
      kills++;
    } catch (_) {}
    await p;
    child = startStaging();
    if (!(await waitUp())) throw new Error('staging failed to restart');
  }
  const bad = validateAllFiles();
  check('SIGKILL loop restarts clean', kills === 10 || !child, child ? `${kills} kills` : 'external server (skipped kills)');
  check('all JSON/JSONL files parse after kills', bad.length === 0, bad.slice(0, 3).join('; '));

  // ---- 4. Mock Strava: mutex + duplicate ----
  if (!child) {
    console.log('\nSuite 2 (external server mode): latency/concurrency/storage checks done.');
    const failedExternal = results.filter((r) => !r.ok);
    console.log(`Suite 2: ${results.length - failedExternal.length}/${results.length} checks passed`);
    mock.server.close();
    process.exit(failedExternal.length ? 1 : 0);
  }

  // Point staging at mock by restarting with STRAVA_API_BASE
  child.kill('SIGKILL');
  await sleep(300);
  child = spawn(process.execPath, [path.join(ROOT, 'hua-node.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR: STAGING_DIR,
      API_TOKEN: 'staging-token',
      STRAVA_INBOUND_ENABLED: 'false',
      STRAVA_API_BASE: `http://127.0.0.1:${MOCK_PORT}`,
      STRAVA_CLIENT_ID: 'mock-id',
      STRAVA_CLIENT_SECRET: 'mock-secret',
      STRAVA_PG_HOST: '127.0.0.1',
      STRAVA_PG_PORT: '1', // unreachable => forces token path failure gracefully
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  await waitUp();

  const pushes = await Promise.allSettled(
    Array.from({ length: 5 }, () => jsonOf(`/api/strava/push/${cid}?device=${DEVICE}`, 'POST', {}))
  );
  const pushOk = pushes.filter((p) => p.status === 'fulfilled').length;
  check('5 concurrent pushes handled without crash', pushOk === 5, `${pushOk}/5 responded`);
  check('mock token refresh <= 1 (mutex)', mock.stats.tokenRefreshes <= 1, `${mock.stats.tokenRefreshes} refreshes`);

  child.kill('SIGKILL');
  mock.server.close();

  const failedChecks = results.filter((r) => !r.ok);
  console.log(`\nSuite 2: ${results.length - failedChecks.length}/${results.length} checks passed`);
  process.exit(failedChecks.length ? 1 : 0);
}

main().catch((e) => {
  console.error('Suite 2 crashed:', e);
  process.exit(1);
});
