/**
 * Running IQ — N=1 experiment ledger.
 *
 * Each training block is a protocol trial. Metrics are computed by hua-node
 * from the same store the app reads; classification is deterministic so a model
 * can quote it instead of inventing causality.
 */
'use strict';

const crypto = require('crypto');
const store = require('./health-store');

const PROTOCOLS = [
  'z2_aerobic_base',
  'threshold_cruise',
  'vo2max_intervals',
  'race_specific_pace',
  'economy_strides_strength',
  'rehab_aerobic_rebuild',
];

function rowsOf(device) {
  return store.dedupeBy(
    (() => {
      const all = store.readAll('running_iq', device);
      const byId = new Map();
      for (const r of all) if (r && r.id) byId.set(r.id, { ...(byId.get(r.id) || {}), ...r });
      return [...byId.values()];
    })(),
    (r) => r.id,
  );
}

function stateOf(device) {
  const rows = rowsOf(device);
  const active = rows.find((r) => r.status === 'active') || null;
  const completed = rows
    .filter((r) => r.status === 'completed')
    .sort((a, b) => (b.completed_at || 0) - (a.completed_at || 0))
    .slice(0, 8);
  return { active_experiment: active, completed_experiments: completed };
}

function startExperiment(device, { protocol, target_weeks, baseline }) {
  if (!PROTOCOLS.includes(protocol)) {
    return { ok: false, error: `protocol must be one of ${PROTOCOLS.join(', ')}` };
  }
  const weeks = [3, 4].includes(Number(target_weeks)) ? Number(target_weeks) : 3;
  const row = {
    id: crypto.randomUUID(),
    protocol,
    started_at: new Date().toISOString().slice(0, 10),
    target_weeks: weeks,
    baseline: baseline || {},
    status: 'active',
  };
  store.append('running_iq', device, [row]);
  return { ok: true, experiment: row };
}

/**
 * responder  : better EF/VDOT or less decoupling, low cost
 * neutral    : flat markers with good adherence and sleep -> change stimulus
 * high_cost  : pain or RHR drift ate the gain
 * confounded : adherence/sleep too noisy to judge the protocol
 */
function classifyExperiment({ delta, cost }) {
  const adherence = Number(cost?.adherence_pct);
  const sleepMin = Number(cost?.avg_sleep_min);
  const painDays = Number(cost?.pain_days) || 0;
  const rhrDrift = Number(cost?.rhr_drift_bpm) || 0;
  if (
    (Number.isFinite(adherence) && adherence < 60) ||
    (Number.isFinite(sleepMin) && sleepMin > 0 && sleepMin < 330)
  ) {
    return {
      outcome: 'confounded',
      reason: 'adherence or sleep too noisy to judge the protocol; retest, do not discard',
    };
  }
  if (painDays >= 2 || rhrDrift > 4) {
    return { outcome: 'high_cost', reason: 'pain days or sustained RHR drift ate the gain' };
  }
  const ef = Number(delta?.ef_easy_pct) || 0;
  const vdot = Number(delta?.vdot) || 0;
  const dec = Number(delta?.decoupling_pct) || 0;
  if (ef > 1 || vdot > 0.3 || dec < -1) {
    return { outcome: 'responder', reason: 'economy/VDOT improved or decoupling fell at low cost' };
  }
  return { outcome: 'neutral', reason: 'flat markers despite good adherence; pivot the stimulus' };
}

function finishExperiment(device, { id, delta, cost, metrics_weeks }) {
  const st = stateOf(device);
  const active = st.active_experiment;
  if (!active || (id && active.id !== id)) {
    return { ok: false, error: 'no matching active experiment' };
  }
  const verdict = classifyExperiment({ delta, cost });
  const row = {
    ...active,
    status: 'completed',
    completed_at: Math.floor(Date.now() / 1000),
    metrics_weeks: metrics_weeks || active.target_weeks,
    delta: delta || {},
    cost: cost || {},
    outcome: verdict.outcome,
    reason: verdict.reason,
  };
  store.append('running_iq', device, [row]);
  return { ok: true, experiment: row, outcome: verdict.outcome, reason: verdict.reason };
}

/** Compact prompt/MCP view: what to double down on and what to pivot away from. */
function coachingContext(device) {
  const st = stateOf(device);
  const last = st.completed_experiments[0] || null;
  return {
    active_experiment: st.active_experiment
      ? {
          protocol: st.active_experiment.protocol,
          started_at: st.active_experiment.started_at,
          target_weeks: st.active_experiment.target_weeks,
        }
      : null,
    last_outcome: last
      ? { protocol: last.protocol, outcome: last.outcome, delta: last.delta, reason: last.reason }
      : null,
    completed: st.completed_experiments.map((e) => ({
      protocol: e.protocol,
      outcome: e.outcome,
      completed_at: new Date((e.completed_at || 0) * 1000).toISOString().slice(0, 10),
    })),
    rules: [
      'double down on responder protocols',
      'pivot away from neutral or high_cost protocols',
      'never discard a confounded protocol without retesting it',
      'summarise completed block deltas in coach_summary during valley weeks',
    ],
  };
}

module.exports = {
  PROTOCOLS,
  stateOf,
  startExperiment,
  finishExperiment,
  classifyExperiment,
  coachingContext,
};
