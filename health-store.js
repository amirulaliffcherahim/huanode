/**
 * hua-node health store — server-side home for HuaBand data.
 *
 * The app stays thin: it uploads what the band reported and reads summaries back.
 * Nothing is kept on the phone except the current session.
 *
 * Storage: append-only JSONL per device, indexed on read. Tiny volume
 * (1440 samples/day/device) and no dependencies.
 *
 * Set API_TOKEN to require `X-HuaBand-Token` on writes.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Encryption at rest. Each JSONL line becomes `v1:<iv>:<tag>:<ct>` (hex parts),
 * AES-256-GCM. Key comes from DATA_KEY (64 hex chars) or is derived from
 * API_TOKEN via scrypt so a single secret protects both.
 */
const DATA_KEY = (() => {
  const raw = process.env.DATA_KEY || '';
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  const seed = raw || process.env.API_TOKEN || '';
  if (!seed) return null; // no key -> plaintext (dev mode)
  return crypto.scryptSync(seed, 'hua-node-data-v1', 32);
})();

function seal(obj) {
  const plain = Buffer.from(JSON.stringify(obj), 'utf8');
  if (!DATA_KEY) return plain.toString();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', DATA_KEY, iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return `v1:${iv.toString('hex')}:${c.getAuthTag().toString('hex')}:${ct.toString('hex')}`;
}

function unseal(line) {
  if (!line.startsWith('v1:')) return JSON.parse(line);
  if (!DATA_KEY) return null; // encrypted file without key -> unreadable
  const [, ivh, tagh, cth] = line.split(':');
  const d = crypto.createDecipheriv('aes-256-gcm', DATA_KEY, Buffer.from(ivh, 'hex'));
  d.setAuthTag(Buffer.from(tagh, 'hex'));
  const plain = Buffer.concat([d.update(Buffer.from(cth, 'hex')), d.final()]);
  return JSON.parse(plain.toString('utf8'));
}

const NL = String.fromCharCode(10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const API_TOKEN = process.env.API_TOKEN || '';

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function safeDevice(id) {
  return String(id || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
}

function fileFor(kind, device) {
  ensureDir();
  return path.join(DATA_DIR, `${kind}-${safeDevice(device)}.jsonl`);
}

function append(kind, device, rows) {
  if (!rows || !rows.length) return 0;
  const f = fileFor(kind, device);
  const buf = rows.map((r) => seal(r)).join('\n') + '\n';
  fs.appendFileSync(f, buf);
  return rows.length;
}

const CHUNK_BYTES = 1 << 20;

/**
 * Stream a JSONL file line by line. The workouts archive is 360 MB; reading it
 * with readFileSync('utf8') built one giant JS string and was the reason a cold
 * percentiles call peaked near 700 MB RSS.
 */
function forEachLine(file, cb) {
  if (!fs.existsSync(file)) return;
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  let carry = '';
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK_BYTES, null);
      if (n <= 0) break;
      carry += buf.toString('utf8', 0, n);
      let nl;
      while ((nl = carry.indexOf(NL)) >= 0) {
        const t = carry.slice(0, nl).trim();
        carry = carry.slice(nl + 1);
        if (t) cb(t);
      }
    }
    const tail = carry.trim();
    if (tail) cb(tail);
  } finally {
    fs.closeSync(fd);
  }
}

function readAll(kind, device) {
  const f = fileFor(kind, device);
  if (!fs.existsSync(f)) return [];
  const out = [];
  forEachLine(f, (t) => {
    try {
      const rec = unseal(t);
      if (rec) out.push(rec);
    } catch (_) {}
  });
  return out;
}

/**
 * Like readAll, but drops heavy keys per record (default: 1 Hz `track`).
 * Unsealing stays per line so the archive size never lands in one string.
 */
function readAllProjected(kind, device, dropKeys = ['track']) {
  const f = fileFor(kind, device);
  if (!fs.existsSync(f)) return [];
  const out = [];
  forEachLine(f, (t) => {
    try {
      const rec = unseal(t);
      if (!rec) return;
      for (const k of dropKeys) {
        if (k === 'track') {
          rec.track_len = Array.isArray(rec.track) ? rec.track.length : 0;
          rec.has_track = rec.track_len > 5;
          // Summarise per-point HR carried by a 17/0A-enriched track, so the
          // index can report a real average without holding the track in RAM.
          let hrSum = 0;
          let hrN = 0;
          if (Array.isArray(rec.track)) {
            for (const p of rec.track) {
              const h = Number(p && (p.hr != null ? p.hr : p.heartRate));
              if (h > 30 && h < 220) {
                hrSum += h;
                hrN++;
              }
            }
          }
          if (hrN > 0) {
            rec.hr_sum = hrSum;
            rec.hr_n = hrN;
          }
          // Richness: points carrying ANY per-point stream, so a later sync
          // that adds cadence/stride/speed beats the same-length row.
          let richN = 0;
          if (Array.isArray(rec.track)) {
            for (const pt of rec.track) {
              richN +=
                (Number(pt && (pt.hr ?? pt.heartRate)) > 0 ? 1 : 0) +
                (Number(pt && pt.cadence) > 0 ? 1 : 0) +
                (Number(pt && pt.stride_mm) > 0 ? 1 : 0) +
                (Number(pt && pt.gct_ms) > 0 ? 1 : 0) +
                (Number(pt && (pt.spd ?? pt.speed)) > 0 ? 1 : 0);
            }
          }
          rec.rich_n = richN;
        }
        delete rec[k];
      }
      out.push(rec);
    } catch (_) {}
  });
  return out;
}

/** Lazily load one workout (with its 1 Hz track) by band workout number. */
function readWorkoutByNumber(device, number) {
  const f = fileFor('workouts', device);
  if (!fs.existsSync(f)) return null;
  // A workout is appended several times (trackless summary first, then one row
  // per sync carrying the GPS track). Returning the first match returned the
  // trackless row, which silently blanked every downstream series. Keep the row
  // with the longest track.
  let best = null;
  let bestLen = -1;
  forEachLine(f, (t) => {
    try {
      const rec = unseal(t);
      if (rec && Number(rec.number) === Number(number)) {
        const len = Array.isArray(rec.track) ? rec.track.length : 0;
        if (len >= bestLen) {
          best = rec;
          bestLen = len;
        }
      }
    } catch (_) {}
  });
  return best;
}

function readJsonlForDevices(kind) {
  ensureDir();
  const out = [];
  for (const f of fs.readdirSync(DATA_DIR)) {
    if (!f.startsWith(`${kind}-`) || !f.endsWith('.jsonl')) continue;
    const device = f.slice(kind.length + 1, -6);
    for (const r of readAll(kind, device)) out.push({ ...r, device });
  }
  return out;
}

/**
 * Single-bucket fallback for legacy device ids. Before the band MAC was known
 * the app read/wrote `default`/`unknown`, so a request could land on an empty
 * bucket while the only real bucket held everything. Resolve a missing bucket
 * to the sole existing one; never guess when the kind has several.
 */
function resolveDevice(kind, device) {
  const want = String(device || 'default');
  if (fs.existsSync(fileFor(kind, want))) return want;
  // Only the legacy placeholder ids fall back to the sole bucket. Any other
  // unknown id stays isolated: a typo must never read or write the real
  // athlete's data (the fuzz probe proved it did).
  if (!['', 'default', 'unknown'].includes(want.trim().toLowerCase())) {
    return want;
  }
  const prefix = `${kind}-`;
  let found = null;
  for (const f of fs.readdirSync(DATA_DIR)) {
    if (!f.startsWith(prefix) || !f.endsWith('.jsonl')) continue;
    if (found) return want; // ambiguous: no fallback
    found = f.slice(prefix.length, -'.jsonl'.length);
  }
  return found || want;
}

/** One-time migration: rewrite any plaintext line as sealed. Idempotent. */
function resealAll() {
  if (!DATA_KEY) return { files: 0, lines: 0, skipped: 'no key' };
  ensureDir();
  let files = 0;
  let lines = 0;
  const CHUNK = 1 << 20;
  for (const f of fs.readdirSync(DATA_DIR)) {
    if (!f.endsWith('.jsonl')) continue;
    const full = path.join(DATA_DIR, f);
    const tmp = `${full}.reseal.tmp`;
    const inFd = fs.openSync(full, 'r');
    const outFd = fs.openSync(tmp, 'w');
    let changed = false;
    let carry = '';
    try {
      const buf = Buffer.allocUnsafe(CHUNK);
      for (;;) {
        const n = fs.readSync(inFd, buf, 0, CHUNK, null);
        if (n <= 0) break;
        carry += buf.toString('utf8', 0, n);
        let nl;
        while ((nl = carry.indexOf(NL)) >= 0) {
          const t = carry.slice(0, nl).trim();
          carry = carry.slice(nl + 1);
          if (!t) continue;
          if (t.startsWith('v1:')) {
            fs.writeSync(outFd, t + NL);
            continue;
          }
          try {
            fs.writeSync(outFd, seal(JSON.parse(t)) + NL);
            changed = true;
            lines += 1;
          } catch (_) {
            fs.writeSync(outFd, t + NL);
          }
        }
      }
      const tail = carry.trim();
      if (tail) {
        if (tail.startsWith('v1:')) {
          fs.writeSync(outFd, tail + NL);
        } else {
          try {
            fs.writeSync(outFd, seal(JSON.parse(tail)) + NL);
            changed = true;
            lines += 1;
          } catch (_) {
            fs.writeSync(outFd, tail + NL);
          }
        }
      }
    } finally {
      fs.closeSync(inFd);
      fs.closeSync(outFd);
    }
    if (changed) {
      fs.renameSync(tmp, full);
      files += 1;
    } else {
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
  }
  return { files, lines };
}

/**
 * CSV export so the data is never trapped on this host.
 * GET /api/health/export?device=X&kind=samples|sleep|totals&from=&to=
 */
function handleExport(q) {
  const device = q.get('device') || '';
  const kind = (q.get('kind') || 'samples').toLowerCase();
  if (!device) return { error: 'device required' };
  if (!['samples', 'sleep', 'totals'].includes(kind)) {
    return { error: 'kind must be samples|sleep|totals' };
  }
  const from = Number(q.get('from') || 0);
  const to = Number(q.get('to') || 0);

  const all = readAll(kind, device);
  const key = kind === 'totals' ? 'day' : 'ts';
  const rows = all.filter((r) => {
    const v = r[key];
    if (key === 'day') {
      const dayNum = Number(String(v || '').replace(/-/g, ''));
      if (from && dayNum < Number(String(new Date(from * 1000).toISOString().slice(0, 10)).replace(/-/g, ''))) return false;
      if (to && dayNum > Number(String(new Date(to * 1000).toISOString().slice(0, 10)).replace(/-/g, ''))) return false;
      return true;
    }
    if (from && v < from) return false;
    if (to && v > to) return false;
    return true;
  });

  const cols = kind === 'samples'
    ? ['ts', 'steps', 'calories', 'distance', 'hr', 'spo2', 'rhr']
    : kind === 'sleep'
      ? ['ts', 'type']
      : ['day', 'steps', 'calories', 'distance'];
  const lines = [cols.join(',')];
  for (const r of rows) {
    lines.push(cols.map((c) => {
      const v = r[c];
      return v == null ? '' : String(v);
    }).join(','));
  }
  return { kind, device, count: rows.length, csv: lines.join(NL) + NL };
}

// ---------- handlers ----------
function handleSamples(body) {
  const device = body.device || 'default';
  const rows = (body.samples || []).filter(
    (s) => Number.isFinite(s.ts) && s.ts > 0
  );
  return { inserted: append('samples', device, rows) };
}

function handleSleep(body) {
  const device = body.device || 'default';
  const rows = (body.frames || []).filter(
    (f) => Number.isFinite(f.ts) && f.ts > 0
  );
  return { inserted: append('sleep', device, rows) };
}

function handleTotals(body) {
  const device = body.device || 'default';
  const row = {
    day: body.day,
    steps: body.steps || 0,
    calories: body.calories || 0,
    distance: body.distance || 0,
    updated: body.updated || Math.floor(Date.now() / 1000),
  };
  if (!row.day) throw new Error('day is required (YYYY-MM-DD)');
  return { inserted: append('totals', device, [row]) };
}

function dedupeBy(items, keyFn) {
  const m = new Map();
  for (const it of items) m.set(keyFn(it), it);
  return [...m.values()];
}

function handleSamplesGet(q) {
  const device = q.get('device') || 'default';
  const from = Number(q.get('from') || 0);
  const to = Number(q.get('to') || 0) || Number.MAX_SAFE_INTEGER;
  const limit = Math.max(1, Math.min(Number(q.get('limit') || 5000), 20000));
  let rows = readAll('samples', device).filter((r) => r.ts >= from && r.ts <= to);
  rows = dedupeBy(rows, (r) => r.ts).sort((a, b) => b.ts - a.ts).slice(0, limit);
  return { device, count: rows.length, samples: rows };
}

function handleSleepGet(q) {
  const device = q.get('device') || 'default';
  const from = Number(q.get('from') || 0);
  let rows = readAll('sleep', device).filter((r) => r.ts >= from);
  rows = dedupeBy(rows, (r) => `${r.ts}:${r.type}`).sort((a, b) => b.ts - a.ts);
  return { device, count: rows.length, frames: rows.slice(0, 2000) };
}

function handleTotalsGet(q) {
  const device = q.get('device') || 'default';
  const days = Math.min(Number(q.get('days') || 7), 90);
  const rows = dedupeBy(readAll('totals', device), (r) => r.day)
    .sort((a, b) => (a.day < b.day ? 1 : -1))
    .slice(0, days);
  return { device, count: rows.length, totals: rows };
}

function handleState(q) {
  const device = q.get('device') || 'default';
  const samples = dedupeBy(readAll('samples', device), (r) => r.ts);
  const totals = dedupeBy(readAll('totals', device), (r) => r.day);
  const lastSampleTs = samples.reduce((m, r) => Math.max(m, r.ts), 0);
  const lastSyncTs = samples.reduce((m, r) => Math.max(m, r.updated || r.ts), 0);
  const latestTotals = totals.sort((a, b) => (a.day < b.day ? 1 : -1))[0] || null;
  return {
    device,
    lastSampleTs,
    lastSyncTs,
    latestTotals,
    sampleCount: samples.length,
    rss_mb: Math.round((process.memoryUsage().rss / 1048576) * 10) / 10,
  };
}

/** 7-day rollup for the dashboard, computed server-side so the app stays thin. */
function handleSummary(q) {
  const device = q.get('device') || 'default';
  const days = Math.min(Number(q.get('days') || 7), 90);
  const cutoff = Math.floor(Date.now() / 1000) - days * 86400;

  const samples = dedupeBy(
    readAll('samples', device).filter((r) => r.ts >= cutoff),
    (r) => r.ts
  );
  const totals = dedupeBy(readAll('totals', device), (r) => r.day);

  const byDay = new Map();
  for (const s of samples) {
    const day = new Date(s.ts * 1000).toISOString().slice(0, 10);
    let d = byDay.get(day);
    if (!d) {
      d = { day, steps: 0, calories: 0, distance: 0, hrSum: 0, hrCount: 0, hrMin: -1, hrMax: -1 };
      byDay.set(day, d);
    }
    d.steps += s.steps || 0;
    d.calories += s.calories || 0;
    d.distance += s.distance || 0;
    const hr = s.hr;
    if (hr > 0) {
      d.hrSum += hr;
      d.hrCount += 1;
      if (d.hrMin < 0 || hr < d.hrMin) d.hrMin = hr;
      if (hr > d.hrMax) d.hrMax = hr;
    }
  }

  const daily = [...byDay.values()]
    .map((d) => ({
      day: d.day,
      steps: d.steps,
      calories: d.calories,
      distance: d.distance,
      hrAvg: d.hrCount ? Math.round(d.hrSum / d.hrCount) : -1,
      hrMin: d.hrMin,
      hrMax: d.hrMax,
    }))
    .sort((a, b) => (a.day < b.day ? 1 : -1));

  return {
    device,
    days,
    daily,
    dailyTotals: totals.slice(0, days),
    latestTotals: totals.sort((a, b) => (a.day < b.day ? 1 : -1))[0] || null,
    sampleCount: samples.length,
  };
}

function handleWorkouts(body) {
  const device = body.device || 'default';
  if (body.workouts != null && !Array.isArray(body.workouts)) {
    throw new Error('workouts must be an array');
  }
  const rows = (body.workouts || []).map((w) => ({
    number: Number(w.number || 0),
    startTime: Number(w.startTime || 0),
    endTime: Number(w.endTime || 0),
    type: w.type ?? null,
    duration: w.duration ?? null,
    distance: w.distance ?? null,
    calories: w.calories ?? null,
    stepCount: w.stepCount ?? null,
    avgHeartRate: w.avgHeartRate ?? null,
    maxHeartRate: w.maxHeartRate ?? null,
    minHeartRate: w.minHeartRate ?? null,
    elevationGain: w.elevationGain ?? null,
    workoutLoad: w.workoutLoad ?? null,
    aerobicEffect: w.aerobicEffect ?? null,
    recoveryTime: w.recoveryTime ?? null,
    zoneBounds:
      Array.isArray(w.zoneBounds) && w.zoneBounds.length
        ? w.zoneBounds.map((v) => Number(v))
        : null,
    zoneSeconds:
      Array.isArray(w.zoneSeconds) && w.zoneSeconds.length
        ? w.zoneSeconds.map((v) => Number(v))
        : null,
    track: Array.isArray(w.track) ? w.track : [],
  }));
  // Deduplicate on write. The app re-uploads every summary on each sync, so
  // without this the JSONL grew ~4x faster than the workouts it described.
  // Identity is (number, startTime, trackLen): the band reuses workout numbers
  // after a reset, so number alone is not unique. A row is accepted only when
  // it is new, or when it carries a longer track than the stored copy
  // (trackless summary -> GPS track arrives later).
  const keyOf = (number, startTime) => `${number}|${startTime}`;
  const best = new Map();
  for (const rec of readAllProjected('workouts', device, ['track'])) {
    const key = keyOf(rec.number || rec.startTime, rec.startTime);
    const len = Number(rec.track_len || 0);
    const rich = Number(rec.rich_n || 0);
    const zones = Array.isArray(rec.zoneSeconds) && rec.zoneSeconds.length ? 1 : 0;
    const prev = best.get(key);
    if (!prev || len > prev.trackLen || rich > (prev.richN || 0)) {
      best.set(key, {
        hasZones: zones || (prev ? prev.hasZones : 0),
        trackLen: Math.max(len, prev ? prev.trackLen : 0),
        richN: Math.max(rich, prev ? prev.richN || 0 : 0),
      });
    }

  }

  const accepted = [];
  const acceptedKeys = new Map();
  for (const r of rows) {
    const key = keyOf(r.number, r.startTime);
    const stored = acceptedKeys.get(key) || best.get(key);
    const rich = Array.isArray(r.track)
      ? r.track.reduce(
          (acc, pt) =>
            acc +
            (Number(pt && (pt.hr ?? pt.heartRate)) > 0 ? 1 : 0) +
            (Number(pt && pt.cadence) > 0 ? 1 : 0) +
            (Number(pt && pt.stride_mm) > 0 ? 1 : 0) +
            (Number(pt && pt.gct_ms) > 0 ? 1 : 0) +
            (Number(pt && (pt.spd ?? pt.speed)) > 0 ? 1 : 0),
          0
        )
      : 0;
    const isNew = !stored;
    // Zone arrays arrived after the first syncs; a row that carries them is an
    // upgrade even when its track is unchanged.
    const hasZones = Array.isArray(r.zoneSeconds) && r.zoneSeconds.length ? 1 : 0;
    const isUpgrade = stored &&
      (r.track.length > stored.trackLen ||
        rich > (stored.richN || 0) ||
        (hasZones && !(stored.hasZones || 0)));
    if (!isNew && !isUpgrade) continue;

    accepted.push(r);
    acceptedKeys.set(key, {
      hasZones: hasZones || (stored ? stored.hasZones || 0 : 0),
      trackLen: Math.max(r.track.length, stored ? stored.trackLen : 0),
      richN: Math.max(rich, stored ? stored.richN || 0 : 0),
    });
  }

  const inserted = append('workouts', device, accepted);
  // Upgrades used to append a second copy; compaction keeps the richest row, so
  // the archive never grows 240x again while later telemetry still wins.
  if (inserted > 0) compactWorkouts(device);
  return {
    inserted,
    skipped: rows.length - accepted.length,
    accepted: accepted.map((r) => ({
      number: r.number,
      startTime: r.startTime,
      trackLen: r.track.length,
    })),
  };
}

/**
 * One-off/incremental archive compaction: keep the richest copy of each
 * workout. The app re-uploads every summary with its 1 Hz track, so 86 runs had
 * become 480 rows / 362 MB and every cold read paid for all of them.
 */
function compactWorkouts(device) {
  const f = fileFor('workouts', device);
  if (!fs.existsSync(f)) return { kept: 0, before_rows: 0, after_bytes: 0 };
  const best = new Map();
  let beforeRows = 0;
  const score = (rec) => {
    const zones = Array.isArray(rec.zoneSeconds) && rec.zoneSeconds.length ? 1e9 : 0;
    const len = Array.isArray(rec.track) ? rec.track.length : 0;
    let rich = 0;
    if (Array.isArray(rec.track)) {
      for (const pt of rec.track) {
        rich +=
          (Number(pt && (pt.hr ?? pt.heartRate)) > 0 ? 1 : 0) +
          (Number(pt && pt.cadence) > 0 ? 1 : 0) +
          (Number(pt && pt.stride_mm) > 0 ? 1 : 0) +
          (Number(pt && pt.gct_ms) > 0 ? 1 : 0) +
          (Number(pt && (pt.spd ?? pt.speed)) > 0 ? 1 : 0);
      }
    }
    return zones + len * 1000 + rich;
  };
  forEachLine(f, (t) => {
    beforeRows++;
    let rec;
    try {
      rec = unseal(t);
    } catch (_) {
      return;
    }
    if (!rec) return;
    const key = `${rec.number}|${rec.startTime}`;
    const s = score(rec);
    const prev = best.get(key);
    if (!prev || s >= prev.s) best.set(key, { s, rec });
  });
  const out = `${[...best.values()].map((v) => seal(v.rec)).join(NL)}${NL}`;
  const tmp = `${f}.compact.tmp`;
  fs.writeFileSync(tmp, out);
  fs.renameSync(tmp, f);
  return {
    kept: best.size,
    before_rows: beforeRows,
    after_bytes: Buffer.byteLength(out),
  };
}

function handleWorkoutsGet(q) {
  const device = q.get('device') || 'default';
  const limit = Math.max(1, Math.min(Number(q.get('limit') || 100), 500));
  // Summaries only: hydrating a 1 Hz track per workout is what made a sync
  // read hundreds of megabytes. Route/detail callers ask readWorkoutByNumber.
  const all = dedupeBy(
    readAllProjected('workouts', device),
    (r) => r.number || r.startTime,
  )
    .sort((a, b) => (a.startTime < b.startTime ? 1 : -1))
    .slice(0, limit)
    .map(({ track_len, has_track, hr_sum, hr_n, rich_n, ...rest }) => rest);
  return { device, count: all.length, workouts: all };
}

function handleSleepStages(body) {
  const device = body.device || 'default';
  const rows = (body.stages || []).map((s) => ({
    ts: Number(s.ts || 0),
    status: Number(s.status || 0),
    name: s.name || '',
  }));
  const inserted = append('sleep_stages', device, rows);
  return { inserted };
}

function handleSleepStagesGet(q) {
  const device = q.get('device') || 'default';
  const since = Number(q.get('since') || 0);
  const limit = Math.max(1, Math.min(Number(q.get('limit') || 3000), 10000));
  const all = dedupeBy(
    readAll('sleep_stages', device).filter((r) => r.ts >= since),
    (r) => r.ts
  )
    .sort((a, b) => a.ts - b.ts)
    .slice(-limit);
  return { device, count: all.length, stages: all };
}

function handleHrv(body) {
  const device = body.device || 'default';
  const rows = (Array.isArray(body.records) ? body.records : [body])
    .filter((r) => r && Number(r.rmssd_ms || 0) > 0)
    .map((r) => ({
      ts: Number(r.ts || Math.floor(Date.now() / 1000)),
      rmssd_ms: Number(r.rmssd_ms),
      ln_rmssd: r.ln_rmssd != null ? Number(r.ln_rmssd) : Math.round(Math.log(Number(r.rmssd_ms)) * 1000) / 1000,
      valid_beats: Number(r.valid_beats || 0),
      avg_sqi: r.avg_sqi != null ? Number(r.avg_sqi) : null,
    }));
  const inserted = append('hrv', device, rows);
  return { inserted };
}

function handleHrvGet(q) {
  const device = q.get('device') || 'default';
  const since = Number(q.get('since') || 0);
  const limit = Math.max(1, Math.min(Number(q.get('limit') || 180), 1000));
  const all = dedupeBy(
    readAll('hrv', device).filter((r) => r.ts >= since),
    (r) => r.ts
  )
    .sort((a, b) => a.ts - b.ts)
    .slice(-limit);
  return { device, count: all.length, records: all };
}

function readBody(req, cb) {
  let data = '';
  let done = false;
  const finish = (err, obj) => {
    if (done) return;
    done = true;
    cb(err, obj);
  };
  req.on('data', (c) => {
    data += c;
    if (data.length > 8 * 1024 * 1024) {
      finish(new Error('payload too large'));
      req.destroy();
    }
  });
  req.on('end', () => {
    try {
      finish(null, data ? JSON.parse(data) : {});
    } catch (e) {
      finish(new Error('invalid JSON'));
    }
  });
  req.on('error', finish);
}

const zlib = require('zlib');

function json(res, code, obj) {
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  const ae = String(res.req?.headers?.['accept-encoding'] || '');
  if (raw.length > 1024 && ae.includes('gzip')) {
    const gz = zlib.gzipSync(raw, { level: 6 });
    res.writeHead(code, {
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'content-length': gz.length,
      vary: 'Accept-Encoding',
    });
    return res.end(gz);
  }
  res.writeHead(code, {
    'content-type': 'application/json',
    'content-length': raw.length,
  });
  res.end(raw);
}

module.exports = {
  handleSamples,
  handleSleep,
  handleTotals,
  handleWorkouts,
  handleSleepStages,
  handleHrv,
  handleSamplesGet,
  handleSleepGet,
  handleTotalsGet,
  handleWorkoutsGet,
  handleSleepStagesGet,
  handleHrvGet,
  handleState,
  handleSummary,
  readAll,
  readAllProjected,
  readJsonlForDevices,
  resolveDevice,
  compactWorkouts,
  readWorkoutByNumber,
  append,
  dedupeBy,
  readBody,
  json,
  API_TOKEN,
  DATA_DIR,
  encrypted: !!DATA_KEY,
  resealAll,
  handleExport,
};
