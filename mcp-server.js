#!/usr/bin/env node
/**
 * hua-node MCP Server (WP-09) — stdio JSON-RPC 2.0, zero external deps.
 *
 * Run via SSH or locally:
 *   node ~/hua-node/mcp-server.js
 *
 * Write tools enqueue commands in sync-queue.js so changes apply on the
 * next band sync (never mutating out-of-band).
 */
'use strict';

const readline = require('readline');
const store = require('./health-store');
const analytics = require('./analytics');
const queue = require('./sync-queue');
const science = require('./science');
const endurance = require('./endurance-store');

const DEFAULT_DEVICE = process.env.HUABAND_DEVICE || '';

const TOOLS = [
  {
    name: 'get_health_summary',
    description: 'Get 7-day daily step, calorie, distance, and HR rollup for the band.',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Band MAC address (or HUABAND_DEVICE env)' },
        days: { type: 'number', description: 'Days to include (default 7)' },
      },
    },
  },
  {
    name: 'get_analytics',
    description: 'Get Readiness score (0-100), 7d vs 28d baselines, sleep efficiency, ACWR, and insights.',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string' },
        days: { type: 'number', description: 'Window in days (default 30)' },
      },
    },
  },
  {
    name: 'get_workouts',
    description: 'List synced workouts with distance, duration, HR, calories, and GPS track count.',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'get_band_state',
    description: 'Get latest sync timestamp, sample count, and today totals.',
    inputSchema: {
      type: 'object',
      properties: { device: { type: 'string' } },
    },
  },
  {
    name: 'list_pending_commands',
    description: 'List pending and recent sync commands queued for the band.',
    inputSchema: {
      type: 'object',
      properties: { device: { type: 'string' } },
    },
  },
  {
    name: 'set_alarms',
    description: 'Queue up to 5 alarms to push on next band sync.',
    inputSchema: {
      type: 'object',
      required: ['alarms'],
      properties: {
        device: { type: 'string' },
        alarms: {
          type: 'array',
          items: {
            type: 'object',
            required: ['hour', 'minute'],
            properties: {
              hour: { type: 'number' },
              minute: { type: 'number' },
              enabled: { type: 'boolean' },
              repeat: { type: 'number', description: 'Bitfield bit0=Mon..bit6=Sun' },
              name: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'set_hr_zones',
    description: 'Queue 6 ascending heart-rate zone boundaries (bpm) to push on next sync.',
    inputSchema: {
      type: 'object',
      required: ['zones'],
      properties: {
        device: { type: 'string' },
        zones: { type: 'array', items: { type: 'number' }, minItems: 6, maxItems: 6 },
      },
    },
  },
  {
    name: 'set_health_toggle',
    description: 'Queue a health monitoring toggle (true_sleep, continuous_hr, auto_spo2, high_hr, low_hr, low_spo2).',
    inputSchema: {
      type: 'object',
      required: ['cmd', 'enabled'],
      properties: {
        device: { type: 'string' },
        cmd: {
          type: 'string',
          enum: ['true_sleep', 'continuous_hr', 'auto_spo2', 'high_hr', 'low_hr', 'low_spo2'],
        },
        enabled: { type: 'boolean' },
        threshold: { type: 'number' },
      },
    },
  },
  {
    name: 'set_device_toggle',
    description: 'Queue a band preference toggle (raise_to_wake, dnd, use_24h, stand_reminder).',
    inputSchema: {
      type: 'object',
      required: ['setting', 'enabled'],
      properties: {
        device: { type: 'string' },
        setting: {
          type: 'string',
          enum: ['raise_to_wake', 'dnd', 'use_24h', 'stand_reminder'],
        },
        enabled: { type: 'boolean' },
      },
    },
  },
  {
    name: 'activate_watchface',
    description: 'Queue activating an installed watchface by fileName on next sync.',
    inputSchema: {
      type: 'object',
      required: ['fileName'],
      properties: {
        device: { type: 'string' },
        fileName: { type: 'string' },
      },
    },
  },
  {
    name: 'create_run_workout',
    description: 'Save a structured outdoor run workout template (warmup, intervals, cooldown, target HR zone).',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        device: { type: 'string' },
        name: { type: 'string' },
        warmupMin: { type: 'number' },
        intervals: { type: 'number' },
        workMin: { type: 'number' },
        restMin: { type: 'number' },
        cooldownMin: { type: 'number' },
        targetZone: { type: 'number', description: '1..5' },
        distanceKm: { type: 'number' },
      },
    },
  },
  {
    name: 'schedule_run',
    description: 'Schedule an outdoor run and queue a band reminder alarm for the next sync.',
    inputSchema: {
      type: 'object',
      required: ['name', 'hour', 'minute'],
      properties: {
        device: { type: 'string' },
        name: { type: 'string' },
        hour: { type: 'number' },
        minute: { type: 'number' },
        repeat: { type: 'number', description: 'Bitfield bit0=Mon..bit6=Sun' },
      },
    },
  },
  {
    name: 'get_readiness_brief',
    description: 'Get Nocturnal RHR z-score, SRI, TST, TSB, Monotony, and multi-signal fatigue flags.',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string' },
        days: { type: 'number', description: 'Window in days (default 14)' },
      },
    },
  },
  {
    name: 'analyze_run',
    description: 'Deep-dive analysis of a run: Minetti GAP, HAP, cadence-lock %, EF, Aerobic Decoupling, TRIMP, and VDOT pacing accuracy.',
    inputSchema: {
      type: 'object',
      required: ['workout_id'],
      properties: {
        workout_id: { type: 'string', description: 'canonical_id (w_<epoch>_run) or Strava activity id' },
        device: { type: 'string' },
      },
    },
  },
  {
    name: 'get_endurance_trajectory',
    description: 'Get Effective VO2max trend, VDOT, HM/Marathon Shape %, race predictions, PMC, and Seiler 3-zone TID.',
    inputSchema: {
      type: 'object',
      properties: {
        weeks: { type: 'number', description: 'Lookback weeks (default 12)' },
        device: { type: 'string' },
      },
    },
  },
  {
    name: 'prescribe_heat_adjusted_paces',
    description: 'Convert current calibrated VDOT E/M/T/I/R paces into heat/dew-point adjusted target paces.',
    inputSchema: {
      type: 'object',
      required: ['temp_c', 'rh_pct'],
      properties: {
        temp_c: { type: 'number', description: 'Air temperature in Celsius' },
        rh_pct: { type: 'number', description: 'Relative humidity (0-100)' },
        device: { type: 'string' },
      },
    },
  },
];

function qParams(obj) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined && v !== null) sp.set(k, String(v));
  }
  return sp;
}

async function callTool(name, args) {
  const a = args || {};
  const device = a.device || DEFAULT_DEVICE;
  switch (name) {
    case 'get_readiness_brief': {
      const pmc = await endurance.getPmcResponse(a.days || 14, device);
      const latest = pmc.latest_day;
      return {
        date: latest?.date || null,
        readiness: latest?.readiness || null,
        recovery: latest?.recovery || null,
        pmc: latest?.pmc || null,
        days_included: pmc.series.length,
      };
    }
    case 'analyze_run': {
      const res = await endurance.analyzeRun(a.workout_id, { device });
      if (!res) throw new Error(`Workout not found: ${a.workout_id}`);
      return {
        canonical_id: res.analytics.canonical_id,
        quality: res.analytics.quality,
        summary: res.analytics.summary,
        load: res.analytics.load,
        physiology: res.analytics.physiology,
        best_efforts: res.analytics.best_efforts,
        annotation: res.annotation,
        weather: res.weather,
      };
    }
    case 'get_endurance_trajectory': {
      const days = Math.max(14, Number(a.weeks || 12) * 7);
      const pmc = await endurance.getPmcResponse(days, device);
      return {
        latest_fitness: pmc.latest_day?.fitness || null,
        latest_pmc: pmc.latest_day?.pmc || null,
        tid_windows: pmc.tid_windows,
        shoes: (await endurance.getShoesWithMileage(device)).shoes,
      };
    }
    case 'prescribe_heat_adjusted_paces': {
      const pmc = await endurance.getPmcResponse(7, device);
      const vdot = pmc.latest_day?.fitness?.vdot_current || endurance.getProfile().vdot.current_vdot || 30.8;
      return science.vdotTrainingPaces(vdot, Number(a.temp_c), Number(a.rh_pct));
    }
    case 'get_health_summary':
      return store.handleSummary(qParams({ device, days: a.days || 7 }));
    case 'get_analytics':
      return analytics.handleAnalytics(qParams({ device, days: a.days || 30 }));
    case 'get_workouts':
      return store.handleWorkoutsGet(qParams({ device, limit: a.limit || 20 }));
    case 'get_band_state':
      return store.handleState(qParams({ device }));
    case 'list_pending_commands':
      return queue.handleQueueListGet(qParams({ device }));
    case 'set_alarms':
      return queue.handleQueuePost({ device, type: 'alarm.set', payload: { alarms: a.alarms } });
    case 'set_hr_zones':
      return queue.handleQueuePost({ device, type: 'hr_zones.set', payload: { zones: a.zones } });
    case 'set_health_toggle':
      return queue.handleQueuePost({
        device,
        type: 'health_toggle.set',
        payload: { cmd: a.cmd, enabled: a.enabled, threshold: a.threshold },
      });
    case 'set_device_toggle':
      return queue.handleQueuePost({
        device,
        type: 'device_toggle.set',
        payload: { setting: a.setting, enabled: a.enabled },
      });
    case 'activate_watchface':
      return queue.handleQueuePost({
        device,
        type: 'watchface.activate',
        payload: { fileName: a.fileName },
      });
    case 'create_run_workout':
      return queue.handlePlanPost({ ...a, device });
    case 'schedule_run':
      return queue.handleSchedulePost({ ...a, device, pushToBand: true });
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (_) {
    return;
  }
  const id = req.id;
  if (req.method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'hua-node', version: '1.0.0' },
      },
    });
  }
  if (req.method === 'notifications/initialized') return;
  if (req.method === 'tools/list') {
    return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  }
  if (req.method === 'tools/call') {
    Promise.resolve()
      .then(() => callTool(req.params?.name, req.params?.arguments))
      .then((out) => send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] },
      }))
      .catch((e) => send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: e.message }] },
      }));
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${req.method}` } });
  }
});
