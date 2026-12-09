# huanode

Zero-dependency Node.js companion server for **[HuaBand](https://github.com/amirulaliffcherahim/huaband)** (HUAWEI Band 11 Pro local-first Android app).

---

## What It Does

1. **Encrypted-at-rest health store** (`health-store.js`) — stores daily totals, minute samples, sleep frames/stages, and workouts as AES-256-GCM JSONL per device.
2. **Readiness & training analytics** (`analytics.js`) — computes 0–100 readiness score, 7d vs 28d baselines, sleep breakdown, ACWR/TSB form, and race predictions.
3. **Live GNSS ephemeris** (`rinex2rtcm.js`) — fetches public IGS broadcast RINEX and encodes pure RTCM 3.3 (`GET /api/agnss/rtcm33`, ~7.4 KB) for fast 3–5 s GPS lock; also serves multi-file PGNSS (`GET /api/pgnss/list`, `GET /api/pgnss/:name`).
4. **Strava sport history API** (`strava-store.js`) — exposes historical Strava activities, stats, PRs, gear, laps, and streams from local PostgreSQL (or JSON snapshot fallback) while keeping all OAuth tokens strictly server-side.
5. **Command queue & run plans** (`sync-queue.js`) + **stdio MCP server** (`mcp-server.js`) — read health metrics and queue band settings/schedules applied on next sync.

---

## Endpoints

All `/api/health/*`, `/api/sync/*`, `/api/workouts/*`, `/api/events`, `/api/strava/*`, and `POST /api/watchfaces/create` routes require `x-huaband-token: <API_TOKEN>` when `API_TOKEN` is set.

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Service health & AGNSS cache status |
| `GET/POST` | `/api/health/{samples,sleep,totals,workouts,sleep_stages}` | Band health data sync |
| `GET` | `/api/health/{summary,analytics,state,export}` | Rollups, readiness analytics, CSV export |
| `GET` | `/api/agnss/rtcm33` | Live RTCM 3.3 ephemeris blob (15 min cache) |
| `GET` | `/api/pgnss/list` & `/api/pgnss/:name` | 6-file PGNSS ephemeris set |
| `GET` | `/api/strava/stats` | Athlete profile, all-time/YTD/4w totals, PRs, gear |
| `GET` | `/api/strava/activities` | Paginated Strava activities (`limit`, `offset`, `sport`) |
| `GET` | `/api/strava/activities/:id` | Activity detail, laps, best efforts, streams |
| `POST` | `/api/strava/sync` | Trigger server-side Strava sync script |
| `GET` | `/api/strava/status` | Token scopes, `scope_warnings`, push ledger, auto-push queue |
| `GET` | `/api/strava/authorize-url` | Ready-to-open OAuth URL requesting `activity:write` |
| `POST` | `/api/strava/push/:canonical_id` | Upload one workout as `.fit.gz` (manual) |
| `GET` | `/api/strava/auto-push` | `enabled` + `max_age_days` |
| `GET` | `/api/strava/watch` | Last watchdog pass: needs-auth reason, last alert, Telegram wired, interval |
| `GET/POST` | `/api/sync/{pending,queue,ack,list}` | Queued band commands |
| `GET/POST` | `/api/workouts/{plans,schedule}` & `/api/events` | Run plans, schedules, race events |
| `GET/POST` | `/api/watchfaces` & `/api/watchfaces/create` | Watchface library |

---

## Configuration (Environment Variables)

```bash
PORT=8787
API_TOKEN=<random-secret-token>          # Required for all protected endpoints
STORE_KEY=<32-byte-hex-encryption-key>   # Enables AES-256-GCM at rest
HUABAND_DEVICE=<band-mac-address>        # Optional default for mcp-server.js

# Optional GNSS overrides (IGS RINEX is enabled by default)
AGNSS_RINEX=1
NTRIP_URL=                               # Optional NTRIP fallback
AGNSS_FILE=                              # Optional local .rtcm/.bin fallback

# Optional Strava PostgreSQL backend (falls back to STRAVA_JSON if unavailable)
STRAVA_PG_HOST=127.0.0.1
STRAVA_PG_PORT=5433
STRAVA_PG_DB=strava
STRAVA_PG_USER=postgres
STRAVA_JSON=./strava-data.json
STRAVA_SYNC_SCRIPT=

# Optional: auto-upload band workouts to Strava after a sync (default off)
STRAVA_AUTO_PUSH=0                 # 1 enables; requires the activity:write scope
STRAVA_AUTO_PUSH_MAX_AGE_DAYS=7    # never backfill workouts older than this
STRAVA_REDIRECT_URI=               # used by GET /api/strava/authorize-url

# Watchdog: retries failed pushes and pings Telegram when the grant needs a human
STRAVA_WATCH_INTERVAL_MIN=0        # >0 starts the in-process watchdog (e.g. 30)
TELEGRAM_BOT_TOKEN=                # optional; alerts fall back to the log
TELEGRAM_CHAT_ID=                  # optional
```

## Run

```bash
node hua-node.js
# Or with PM2:
pm2 start hua-node.js --name hua-node
```

## Related

- Android client & Dart protocol library: **[huaband](https://github.com/amirulaliffcherahim/huaband)**
