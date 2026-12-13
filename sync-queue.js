/**
 * hua-node encrypted sync command queue + outdoor run plans/schedules (WP-07, WP-09).
 *
 * Commands are queued here (via HTTP API or MCP) and drained by the app at the
 * end of every band sync, then acked. Changes only hit the watch on sync.
 */
'use strict';

const crypto = require('crypto');
const store = require('./health-store');

function mergeQueue(device) {
  const rows = store.readAll('queue', device);
  const byId = new Map();
  for (const r of rows) {
    if (!r.id) continue;
    const prev = byId.get(r.id) || {};
    byId.set(r.id, { ...prev, ...r });
  }
  return [...byId.values()];
}

function handleQueuePost(body) {
  const device = body.device || 'default';
  const type = String(body.type || '').trim();
  if (!type) return { error: 'type required' };
  const id = crypto.randomUUID();
  const cmd = {
    id,
    type,
    payload: body.payload || {},
    status: 'pending',
    createdAt: Math.floor(Date.now() / 1000),
  };
  store.append('queue', device, [cmd]);
  return cmd;
}

function handlePendingGet(q) {
  const device = q.get('device') || 'default';
  const commands = mergeQueue(device)
    .filter((c) => c.status === 'pending')
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  return { device, count: commands.length, commands };
}

function handleQueueListGet(q) {
  const device = q.get('device') || 'default';
  const commands = mergeQueue(device)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 50);
  return { device, count: commands.length, commands };
}

function handleAckPost(body) {
  const device = body.device || 'default';
  const id = String(body.id || '').trim();
  if (!id) return { error: 'id required' };
  const status = body.status === 'error' ? 'error' : 'ok';
  const row = {
    id,
    status,
    detail: String(body.detail || ''),
    ackedAt: Math.floor(Date.now() / 1000),
  };
  store.append('queue', device, [row]);
  return { ok: true, ...row };
}

// ---------- Outdoor Run Plans & Schedules (WP-07) ----------

function handlePlanPost(body) {
  const device = body.device || 'default';
  const id = body.id || crypto.randomUUID();
  const plan = {
    id,
    name: String(body.name || 'Outdoor Run'),
    warmupMin: Number(body.warmupMin ?? 5),
    intervals: Number(body.intervals ?? 4),
    workMin: Number(body.workMin ?? 3),
    restMin: Number(body.restMin ?? 2),
    cooldownMin: Number(body.cooldownMin ?? 5),
    targetZone: Number(body.targetZone ?? 3), // 1..5
    distanceKm: Number(body.distanceKm ?? 5),
    updatedAt: Math.floor(Date.now() / 1000),
  };
  store.append('plans', device, [plan]);
  return plan;
}

function handlePlansGet(q) {
  const device = q.get('device') || 'default';
  const plans = store
    .dedupeBy(store.readAll('plans', device), (p) => p.id)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { device, count: plans.length, plans };
}

function handleSchedulePost(body) {
  const device = body.device || 'default';
  const id = body.id || crypto.randomUUID();
  const sched = {
    id,
    name: String(body.name || 'Run'),
    hour: Number(body.hour ?? 7),
    minute: Number(body.minute ?? 0),
    repeat: Number(body.repeat ?? 0), // bitfield Mon..Sun
    enabled: body.enabled !== false,
    updatedAt: Math.floor(Date.now() / 1000),
  };
  store.append('schedules', device, [sched]);
  if (body.pushToBand !== false) {
    handleQueuePost({
      device,
      type: 'workout_schedule.set',
      payload: sched,
    });
  }
  return sched;
}

function handleSchedulesGet(q) {
  const device = q.get('device') || 'default';
  const schedules = store
    .dedupeBy(store.readAll('schedules', device), (s) => s.id)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { device, count: schedules.length, schedules };
}

function isIsoDate(v) {
  const value = String(v || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const t = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value;
}

function handleEventPost(body) {
  const device = body.device || 'default';
  const date = String(
    body.date || new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10),
  );
  if (!isIsoDate(date)) throw new Error('date must be YYYY-MM-DD');
  const id = body.id || crypto.randomUUID();
  const distanceKm = Number(body.distanceKm ?? body.distance_km ?? 10);
  if (!Number.isFinite(distanceKm) || distanceKm <= 0) {
    throw new Error('distance_km must be a positive number');
  }
  const targetRaw =
    body.target_time_s != null
      ? Number(body.target_time_s)
      : body.targetMin != null
        ? Math.round(Number(body.targetMin) * 60)
        : null;
  const targetTimeS = targetRaw && targetRaw > 0 ? Math.round(targetRaw) : null;
  const priority =
    body.priority === 'B' || body.priority === 'C' ? body.priority : 'A';
  const ev = {
    id,
    name: String(body.name || 'Race Event'),
    date,
    distanceKm,
    // `targetMin` stays for older app builds; seconds is the canonical field.
    targetMin: targetTimeS != null ? targetTimeS / 60 : null,
    target_time_s: targetTimeS,
    priority,
    deleted: body.deleted === true,
    updatedAt: Math.floor(Date.now() / 1000),
  };
  store.append('events', device, [ev]);
  return ev;
}

function handleEventsGet(q) {
  const device = q.get('device') || 'default';
  const events = store
    .dedupeBy(store.readAll('events', device), (e) => e.id)
    .filter((e) => !e.deleted)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  return { device, count: events.length, events };
}

module.exports = {
  handleQueuePost,
  handlePendingGet,
  handleQueueListGet,
  handleAckPost,
  handlePlanPost,
  handlePlansGet,
  handleSchedulePost,
  handleSchedulesGet,
  handleEventPost,
  handleEventsGet,
};
