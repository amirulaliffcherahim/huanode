/**
 * One calendar payload for REST (/api/calendar) and MCP (get_calendar), so the
 * two can never disagree about runs, marks, sessions, races or next_event.
 */
'use strict';

const store = require('./health-store');
const endurance = require('./endurance-store');
const queue = require('./sync-queue');
const aiPlanner = require('./ai-planner');
const science = require('./science');
const G = require('./planner-guardrails');

function isoToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

async function buildCalendar(device, from = '', to = '') {
  const dev = store.resolveDevice('workouts', device);
  const devParams = new URLSearchParams({ device: dev, from, to });
  const idx = await endurance.buildWorkoutIndex(dev);
  const inRange = (d) => d && (!from || d >= from) && (!to || d <= to);

  const runs = Object.entries(idx.workouts)
    .map(([id, w]) => ({
      id,
      date: w.local_date || '',
      title: w.summary?.title || w.sport_raw || 'Run',
      sport: w.sport_family || '',
      distance_m: w.summary?.distance_m ?? 0,
      moving_s: w.summary?.moving_s ?? 0,
      source: w.sources?.strava ? 'strava' : 'band',
    }))
    .filter((r) => r.sport === 'run' && inRange(r.date));

  // Soreness / pain logs stick to a workout; project them onto its local date.
  const anns = endurance.getAnnotations().annotations || {};
  const painFromWorkouts = Object.entries(anns)
    .map(([id, a]) => ({
      id,
      date: idx.workouts[id]?.local_date || '',
      site: a?.pain_site || null,
      soreness: a?.soreness ?? null,
    }))
    .filter((x) => x.date && (x.site || x.soreness != null));
  const painLogs = store
    .dedupeBy(
      store.readAll('pain_logs', dev),
      (p) => p.id || `${p.date}|${p.site}|${p.severity}`,
    )
    .map((p) => ({
      id: p.id || `pain_${p.date}`,
      date: p.date,
      site: p.site,
      soreness: p.severity ?? null,
      note: p.note || null,
    }))
    .filter((p) => p.date && (p.site || p.soreness != null));
  const pain = [...painFromWorkouts, ...painLogs].filter((x) => inRange(x.date));

  const marks = store
    .dedupeBy(store.readAll('calendar_marks', dev), (m) => m.date)
    .filter((m) => inRange(m.date));

  const vdot = endurance.getProfile().vdot?.current_vdot || 30.8;
  const allEvents = queue
    .handleEventsGet(devParams)
    .events.map((e) => science.enrichEvent(e, vdot))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  const events = allEvents.filter((e) => inRange(e.date));

  const today = isoToday();
  const upcoming = allEvents.find((e) => e.date >= today) || null;
  const planWeek = G.blockPhase(G.nextMonday(new Date()), allEvents).phase;
  const daysOut = upcoming
    ? Math.ceil(
        (Date.parse(upcoming.date + 'T00:00:00Z') -
          Date.parse(today + 'T00:00:00Z')) /
          86400000,
      )
    : null;
  const nextEvent = upcoming
    ? {
        ...upcoming,
        days_out: daysOut,
        weeks_out: daysOut == null ? null : Math.ceil(daysOut / 7),
        block_phase: planWeek,
      }
    : null;

  return {
    from,
    to,
    runs,
    marks,
    pain,
    events,
    next_event: nextEvent,
    plans: queue.handlePlansGet(devParams).plans,
    sessions: aiPlanner.sessionsInRange(dev, from, to),
    session_done: aiPlanner.sessionDoneRows(dev).filter((r) => r.done),
    schedules: queue.handleSchedulesGet(devParams).schedules,
  };
}

module.exports = { buildCalendar };
