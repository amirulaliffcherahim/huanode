process.env.DATA_DIR =
  process.env.DATA_DIR || require('path').join(__dirname, '.tmp-test-mcp');
process.env.API_TOKEN = 'mcp-test-token';

const fs = require('fs');
const http = require('http');
const assert = require('assert');
const test = require('node:test');
const { after, before } = require('node:test');

const store = require('./health-store');
const analytics = require('./analytics');
const endurance = require('./endurance-store');
const ai = require('./ai-planner');
const G = require('./planner-guardrails');
const { createMcpHttpHandler } = require('./mcp-server');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const MAC = 'D8:CC:98:E7:18:77';
const TOKEN = 'mcp-test-token';
const now = Math.floor(Date.now() / 1000);
let httpServer = null;
let baseUrl = null;
let client = null;

function parse(result) {
  const text = result?.content?.[0]?.text || '{}';
  return JSON.parse(text);
}

function seed() {
  store.append('workouts', MAC, [
    {
      number: 21,
      startTime: now - 3 * 3600,
      endTime: now - 3 * 3600 + 1800,
      type: 1,
      typeName: 'Outdoor run',
      duration: 1800,
      distance: 5000,
      avgHeartRate: 150,
      maxHeartRate: 170,
      zoneSeconds: [60, 120, 300, 200, 100],
      zoneBounds: [120, 135, 150, 165, 180, 190],
      track: [{ hr: 140 }, { hr: 150 }, { hr: 160 }],
    },
  ]);
  store.append('samples', MAC, [
    { ts: now - 86400 - 60, hr: 60, rhr: 52, spo2: 97, steps: 100 },
    { ts: now - 2 * 86400 - 60, hr: 62, rhr: 53, spo2: 96, steps: 120 },
    { ts: now - 3600, hr: 70, rhr: 54, spo2: 98, steps: 80 },
  ]);
  store.append('events', MAC, [
    {
      id: 'ev-mcp-half',
      name: 'Twincity',
      date: '2027-01-24',
      distanceKm: 21.1,
      targetMin: 140,
      target_time_s: 8400,
      priority: 'A',
      deleted: false,
      updatedAt: 1,
    },
  ]);
}

before(async () => {
  seed();
  const handler = createMcpHttpHandler({ token: TOKEN });
  httpServer = http.createServer((req, res) => {
    handler(req, res).catch((err) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    });
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${httpServer.address().port}/mcp`;

  client = new Client({ name: 'hua-node-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(baseUrl), {
    requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
  });
  await client.connect(transport);
});

after(async () => {
  try {
    await client?.close();
  } catch (_) {}
  if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
  try {
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  } catch (_) {}
});

test('/mcp rejects a missing or wrong token with 401', async () => {
  const status = (headers) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          method: 'POST',
          hostname: '127.0.0.1',
          port: httpServer.address().port,
          path: '/mcp',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...headers,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'probe', version: '0' },
          },
        }),
      );
    });
  assert.strictEqual(await status({}), 401);
  assert.strictEqual(await status({ authorization: 'Bearer wrong' }), 401);
  assert.strictEqual(await status({ 'x-huaband-token': TOKEN }), 200);
});

test('tools, prompts and resource registries are complete', async () => {
  const tools = await client.listTools();
  assert.strictEqual(tools.tools.length, 14);
  const names = tools.tools.map((t) => t.name).sort();
  for (const required of [
    'get_coaching_rules',
    'get_morning_checkin',
    'list_runs',
    'get_run_analysis',
    'get_run_route',
    'get_fitness_summary',
    'get_wellness_trends',
    'get_calendar',
    'log_checkin_or_pain',
    'mark_session_done',
    'propose_weekly_plan',
    'propose_calendar_edit',
    'propose_coaching_rules_update',
    'commit_proposal',
  ]) {
    assert.ok(names.includes(required), `missing ${required}`);
  }
  for (const t of tools.tools) {
    assert.ok(t.inputSchema && t.inputSchema.type === 'object', `${t.name} schema`);
  }
  const prompts = await client.listPrompts();
  assert.strictEqual(prompts.prompts.length, 3);
  const resources = await client.listResources();
  assert.strictEqual(resources.resources.length, 1);
  assert.strictEqual(resources.resources[0].uri, 'huaband://athlete/context');
});

test('morning check-in and run analysis match REST numbers', async () => {
  const res = parse(
    await client.callTool({ name: 'get_morning_checkin', arguments: { device: MAC } }),
  );
  const rest = analytics.handleAnalytics(
    new URLSearchParams({ device: MAC, days: '7' }),
  );
  assert.strictEqual(res.resting_hr.rhr_7d, rest.baselines.rhr7d);
  assert.strictEqual(res.spo2.avg_7d, rest.baselines.spo2Avg7d);
  assert.strictEqual(res.readiness.score, rest.readiness.score);
  assert.ok(res.next_event && res.next_event.aimed_pace_s_km === 398);

  const idx = await endurance.buildWorkoutIndex(MAC);
  const id = Object.keys(idx.workouts)[0];
  const run = parse(
    await client.callTool({ name: 'get_run_analysis', arguments: { device: MAC, canonical_id: id } }),
  );
  const direct = await endurance.analyzeRun(id, { device: MAC });
  assert.strictEqual(run.summary?.distance_m, direct.summary?.distance_m);
  assert.strictEqual(run.load?.trimp ?? run.trimp, direct.trimp);

  const list = parse(
    await client.callTool({ name: 'list_runs', arguments: { device: MAC } }),
  );
  assert.ok(list.runs.length >= 1);
  assert.ok(list.runs.every((r) => r.track === undefined));
});

test('propose_weekly_plan is 2-step, validates, and commits once', async () => {
  const prefs = ai.prefsOf(MAC);
  const ctx = await G.buildContext(MAC);
  const env = G.computeEnvelope(ctx, prefs);

  const badDays = Array.from({ length: 7 }, (_, i) => ({
    date: new Date(Date.parse(ctx.weekStart + 'T00:00:00Z') + i * 86400000)
      .toISOString()
      .slice(0, 10),
    sessions: [],
  }));
  badDays[0].sessions.push({
    type: 'run',
    title: 'Too far',
    intensity: 'threshold',
    distance_km: 40,
    duration_min: 300,
  });
  const bad = parse(
    await client.callTool({
      name: 'propose_weekly_plan',
      arguments: { device: MAC, week_start: ctx.weekStart, days: badDays },
    }),
  );
  assert.ok(bad.violations && bad.violations.length > 0);
  assert.strictEqual(bad.confirmation_token, undefined);

  const plan = ai.deterministicPlan(ctx, env, prefs, ctx.weekStart);
  const rowsBefore = store.readAll('ai_weekly_plans', MAC).length;
  const proposal = parse(
    await client.callTool({
      name: 'propose_weekly_plan',
      arguments: { device: MAC, week_start: ctx.weekStart, days: plan.days },
    }),
  );
  assert.ok(proposal.confirmation_token);
  assert.strictEqual(store.readAll('ai_weekly_plans', MAC).length, rowsBefore);

  const committed = parse(
    await client.callTool({
      name: 'commit_proposal',
      arguments: { confirmation_token: proposal.confirmation_token },
    }),
  );
  assert.strictEqual(committed.ok, true);
  assert.strictEqual(committed.committed, 'weekly_plan');
  assert.strictEqual(store.readAll('ai_weekly_plans', MAC).length, rowsBefore + 1);

  const reused = parse(
    await client.callTool({
      name: 'commit_proposal',
      arguments: { confirmation_token: proposal.confirmation_token },
    }),
  );
  assert.strictEqual(reused.ok, false);
  assert.match(reused.error, /unknown or already used/);
});
