/**
 * Strava watchdog: retry failed pushes, and nag the owner when the grant is
 * missing the activity:write scope (the one thing only a human can fix).
 *
 * Zero dependencies. Runs either as a CLI (`node strava-watch.js`, good for a
 * pm2 cron) or as an in-process timer started by hua-node.js.
 *
 * Env:
 *   STRAVA_WATCH_INTERVAL_MIN   timer interval (0/absent = no timer)
 *   TELEGRAM_BOT_TOKEN          optional; without it alerts only hit the log
 *   TELEGRAM_CHAT_ID            optional
 *   STRAVA_REDIRECT_URI         used to build the authorize URL in the alert
 */
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');

const pusher = require('./strava-pusher');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_PATH = path.join(DATA_DIR, 'meta', 'strava_watch.json');
const MAX_RETRY_PER_RUN = 3;
const ALERT_REPEAT_MS = 6 * 3600 * 1000;

function readState(p = STATE_PATH) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {
    return {};
  }
}

function writeState(obj, p = STATE_PATH) {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
    fs.renameSync(tmp, p);
  } catch (_) {}
}

/**
 * Chat id: env first, else the first chat that ever messaged the bot
 * (bot.getUpdates), cached so the alert path never depends on a manual env
 * edit. Set TELEGRAM_CHAT_ID to pin a specific chat.
 */
function resolveChatId() {
  const envId = process.env.TELEGRAM_CHAT_ID;
  if (envId) return Promise.resolve(String(envId));
  const cachePath = path.join(DATA_DIR, "meta", "strava_telegram.json");
  const cached = readState(cachePath);
  if (cached && cached.chatId) return Promise.resolve(String(cached.chatId));
  return new Promise((resolve) => {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return resolve(null);
    https
      .get(`https://api.telegram.org/bot${token}/getUpdates`, { timeout: 8000 }, (res) => {
        let s = "";
        res.on("data", (d) => (s += d));
        res.on("end", () => {
          try {
            const j = JSON.parse(s);
            const msgs = (j.result || []).map((u) => u.message || u.edited_message || u.channel_post).filter(Boolean);
            const last = msgs[msgs.length - 1];
            if (!last || !last.chat) return resolve(null);
            writeState({ chatId: last.chat.id, at: new Date().toISOString() }, cachePath);
            resolve(String(last.chat.id));
          } catch (_) {
            resolve(null);
          }
        });
      })
      .on("error", () => resolve(null));
  });
}
function postTelegram(text) {
  return new Promise(async (resolve) => {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = await resolveChatId();
    if (!token || !chatId) return resolve({ sent: false, reason: 'telegram_not_configured' });
    const body = JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: false });
    const req = https.request(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
        timeout: 10000,
      },
      (res) => {
        let s = '';
        res.on('data', (d) => (s += d));
        res.on('end', () => resolve({ sent: res.statusCode === 200, status: res.statusCode }));
      }
    );
    req.on('timeout', () => req.destroy(new Error('telegram timeout')));
    req.on('error', (e) => resolve({ sent: false, reason: e.message }));
    req.write(body);
    req.end();
  });
}

/**
 * One watchdog pass.
 *
 * deps lets the tests drive every branch without network or PostgreSQL:
 *   pusher     { getStatus, pushWorkout, buildAuthorizeUrl, autoPushMaxAgeDays, _readPushState }
 *   sendAlert  (text) => Promise<{sent:boolean}>
 *   now        ms epoch
 */
async function runOnce({
  client = pusher,
  sendAlert = postTelegram,
  statePath = STATE_PATH,
  now = Date.now(),
  device = process.env.STRAVA_DEVICE || 'D8:CC:98:E7:18:77',
} = {}) {
  const state = readState(statePath);
  const result = { needsAuth: false, reason: null, retried: 0, pushed: 0, failed: 0, alerted: false };

  const status = await client.getStatus();
  const token = status.token || {};
  const needsAuth = !token.configured || !token.has_write_scope;

  if (needsAuth) {
    const reason = !token.configured ? 'no_token' : 'missing_write_scope';
    const authorizeUrl = client.buildAuthorizeUrl(process.env.STRAVA_REDIRECT_URI);
    const sameReason = state.lastReason === reason;
    const recent = now - (state.alertedAt || 0) < ALERT_REPEAT_MS;
    let alerted = false;
    if (!sameReason || !recent) {
      const text =
        `HuaBand · Strava needs you\n` +
        `${reason === 'no_token' ? 'No Strava token stored.' : 'Token lacks activity:write.'}\n` +
        `Authorize: ${authorizeUrl}`;
      const sent = await sendAlert(text);
      alerted = true;
      writeState(
        {
          ...state,
          lastReason: reason,
          alertedAt: now,
          lastCheckAt: now,
          alert: text,
          telegramSent: sent.sent === true,
        },
        statePath
      );
    } else {
      writeState({ ...state, lastCheckAt: now }, statePath);
    }
    return { ...result, needsAuth: true, reason, alerted };
  }

  // Scope is good: retry recent failures once, oldest first.
  const pushes = (await client._readPushState()).pushes || {};
  const maxAgeS = client.autoPushMaxAgeDays() * 86400;
  const nowS = Math.floor(now / 1000);
  const candidates = Object.entries(pushes)
    .filter(([, v]) => v.status === 'failed' || v.status === 'pending')
    .sort((a, b) => String(a[1].updated_at || '').localeCompare(String(b[1].updated_at || '')));

  const failures = [];
  for (const [cid] of candidates) {
    if (result.retried >= MAX_RETRY_PER_RUN) break;
    const m = /^w_(\d+)_/.exec(String(cid));
    const startS = m ? Number(m[1]) : 0;
    if (!startS || nowS - startS > maxAgeS) continue;
    result.retried++;
    try {
      const r = await client.pushWorkout(cid, device);
      if (r && (r.status === 'synced' || r.activity_id)) result.pushed++;
    } catch (e) {
      result.failed++;
      failures.push(`${cid}: ${e.message}`);
    }
  }

  if (failures.length) {
    const text = `HuaBand · Strava push failing (${failures.length})\n${failures.slice(0, 3).join('\n')}`;
    const key = `push_failed:${failures[0]}`;
    const recent = state.lastReason === key && now - (state.alertedAt || 0) < ALERT_REPEAT_MS;
    if (!recent) {
      await sendAlert(text);
      result.alerted = true;
      writeState({ ...state, lastReason: key, alertedAt: now, lastCheckAt: now, alert: text }, statePath);
      return result;
    }
  }

  writeState(
    {
      ...state,
      lastReason: failures.length ? state.lastReason : 'ok',
      ...(failures.length ? {} : { alertedAt: 0 }),
      lastCheckAt: now,
      lastResult: result,
    },
    statePath
  );
  return result;
}

function start({ intervalMs = 30 * 60000 } = {}) {
  const tick = () =>
    runOnce().catch((e) => console.error(`[strava-watch] ${e.message}`));
  setTimeout(tick, 60 * 1000).unref?.();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  console.log(`[strava-watch] every ${Math.round(intervalMs / 60000)} min`);
  return timer;
}

module.exports = { runOnce, postTelegram, resolveChatId, start, STATE_PATH, _readState: readState };

if (require.main === module) {
  runOnce()
    .then((r) => {
      console.log(JSON.stringify(r));
    })
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
