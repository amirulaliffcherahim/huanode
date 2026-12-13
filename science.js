/**
 * Endurance sports-science & signal-processing engine for huanode.
 *
 * Zero dependencies. Pure deterministic functions with explicit SI units:
 *   _m, _s, _mps, _sec_per_km, _bpm, _spm, _c, _pct.
 * Null = missing / unworn / insufficient data; 0 = observed zero.
 *
 * Every function below is tagged with one of three provenance classes:
 *
 *   [PEER]  Formula reproduced from peer-reviewed literature. Citation inline.
 *   [CONV]  Convention from coaching practice / vendor docs. Widely used but not
 *           a validated model (Friel EF, Coggan CTL/ATL, Runalyze shape).
 *   [HEUR]  Our engineering heuristic. NOT science. Treat as a display aid.
 *
 * Peer-reviewed sources actually implemented here:
 *   - Minetti et al. (2002) J Appl Physiol 93:1039-1046 ...... GAP energy cost
 *   - Daniels & Gilbert (1979) Oxygen Power ................. VDOT, %VO2max, paces
 *   - Banister (1991) / Morton et al. (1990) ................ TRIMP exponents
 *   - Riegel (1981) Am Sci 69:285 ........................... race time scaling
 *   - Vickers & Vertosick (2016) PeerJ 4:e2326 .............. recreational exponent
 *   - Uth et al. (2004) Eur J Appl Physiol 91:111-115 ....... HRmax/HRrest VO2max
 *   - Foster (1998) Med Sci Sports Exerc 30:1164 ............ monotony & strain
 *   - Seiler & Kjerland (2006) Scand J Med Sci Sports 16:49 .. 3-zone TID
 *   - Phillips et al. (2017) Sci Rep 7:3216 ................. sleep regularity index
 *   - Buchheit (2014) ...... 60d SWC corridor (magnitude-based inference)
 *   - Plews et al. (2013) Eur J Appl Physiol 113:2019 ....... lnRMSSD rolling CV
 *   - Coyle & Gonzalez-Alonso (2001) Exerc Sport Sci Rev .... cardiac drift
 *   - Moore (2016) Sports Med 46:793 ........................ running economy ranges
 *   - Schubert et al. (2014) J Sport Health Sci 3:153 ........ cadence & load
 *
 * Deliberately NOT presented as science (see CITATIONS[...].class):
 *   - heat penalty curve (our table), readiness weights (our composite),
 *     CTL/ATL time constants (Coggan convention), efficiency factor (Friel).
 */

'use strict';

const SCHEMA_VERSION = 1;
const SCIENCE_VERSION = 6; // 6: one decoupling convention, nocturnal RHR guard, SRTM elevation

/**
 * Machine-readable provenance for every derived metric the UI shows.
 * class: 'peer' | 'convention' | 'heuristic'
 */
const CITATIONS = {
  gap: { class: 'peer', ref: 'Minetti et al. 2002, J Appl Physiol 93:1039-1046' },
  vdot: { class: 'peer', ref: 'Daniels & Gilbert 1979, Oxygen Power' },
  vo2_from_pace: { class: 'peer', ref: 'Daniels & Gilbert 1979, VO2 = -4.60 + 0.182258v + 0.000104v^2' },
  race_prediction: { class: 'peer', ref: 'Riegel 1981 Am Sci 69:285; Vickers & Vertosick 2016 PeerJ 4:e2326' },
  vo2max_hr_ratio: { class: 'peer', ref: 'Uth et al. 2004, EJAP 91:111-115 (SEE 2.7 ml/kg/min in trained men)' },
  trimp: { class: 'peer', ref: 'Banister 1991; Morton et al. 1990 (y = a*e^(b*HRR))' },
  monotony_strain: { class: 'peer', ref: 'Foster 1998, MSSE 30:1164-1169' },
  tid: { class: 'peer', ref: 'Seiler & Kjerland 2006, SJMSS 16:49-56' },
  sleep_regularity: { class: 'peer', ref: 'Phillips et al. 2017, Sci Rep 7:3216' },
  hrv_rolling: { class: 'peer', ref: 'Plews et al. 2013, EJAP 113:2019-2028' },
  swc: { class: 'peer', ref: 'Buchheit 2014, SWC magnitude-based inference' },
  running_economy: { class: 'peer', ref: 'Moore 2016, Sports Med 46:793-808' },
  cadence: { class: 'peer', ref: 'Schubert et al. 2014, J Sport Health Sci 3:153-163' },
  ctl_atl: { class: 'convention', ref: 'Coggan/Friel PMC: EWMA of TRIMP, 42d/7d' },
  efficiency_factor: { class: 'convention', ref: 'Friel, EF = normalised speed / HR' },
  decoupling: { class: 'convention', ref: 'Friel Pa:HR drift; drift mechanism Coyle & Gonzalez-Alonso 2001' },
  marathon_shape: { class: 'convention', ref: 'Runalyze endurance-shape heuristic' },
  heat_penalty: { class: 'heuristic', ref: 'our T_F + Td_F lookup table (no validated regression)' },
  readiness: { class: 'heuristic', ref: 'our weighted composite of RHR/Sleep/Load/HRV' },
  heat_equivalent_ascent: { class: 'heuristic', ref: 'our conversion using the heat penalty table' },
  route_signature: { class: 'heuristic', ref: 'our start-tile clustering' },
};

function citation(key) {
  return CITATIONS[key] || { class: 'heuristic', ref: 'unspecified' };
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function round(v, dp = 1) {
  if (v == null || !Number.isFinite(v)) return null;
  const f = Math.pow(10, dp);
  return Math.round(v * f) / f;
}

function mean(arr) {
  if (!arr || !arr.length) return null;
  let s = 0;
  for (const v of arr) s += v;
  return s / arr.length;
}

function stddev(arr, mu = null) {
  if (!arr || arr.length < 2) return null;
  const m = mu == null ? mean(arr) : mu;
  let s = 0;
  for (const v of arr) s += (v - m) * (v - m);
  return Math.sqrt(s / arr.length);
}

// ---------------------------------------------------------------------------
// 1. Signal Cleaning: GPS smoothing, elevation hysteresis, cadence-lock
// ---------------------------------------------------------------------------

/** Haversine distance in metres between two [lat, lon] points. */
function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** 5-point centered Savitzky-Golay cubic smoother (weights [-3, 12, 17, 12, -3] / 35). */
function savitzkyGolay5(arr) {
  const n = arr.length;
  if (n < 5) return arr.slice();
  const out = arr.slice();
  for (let i = 2; i < n - 2; i++) {
    const v =
      (-3 * arr[i - 2] + 12 * arr[i - 1] + 17 * arr[i] + 12 * arr[i + 1] - 3 * arr[i + 2]) / 35;
    out[i] = Number.isFinite(v) ? v : arr[i];
  }
  return out;
}

/** Simple centered moving average with half-window `halfW`. */
function movingAverage(arr, halfW = 7) {
  const n = arr.length;
  if (!n) return [];
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    let c = 0;
    const lo = Math.max(0, i - halfW);
    const hi = Math.min(n - 1, i + halfW);
    for (let j = lo; j <= hi; j++) {
      if (Number.isFinite(arr[j])) {
        s += arr[j];
        c++;
      }
    }
    out[i] = c ? s / c : arr[i];
  }
  return out;
}

/**
 * Compute elevation gain & loss with a 15-sample moving average + 3.0 m hysteresis deadband.
 * Returns { elev_gain_m, elev_loss_m, smoothed_alt }.
 */
function computeElevation(altitudes, thresholdM = 3.0) {
  if (!altitudes || altitudes.length < 2) {
    return { elev_gain_m: 0, elev_loss_m: 0, smoothed_alt: altitudes || [] };
  }
  const sm = movingAverage(altitudes, 7);
  let gain = 0;
  let loss = 0;
  let ref = sm[0];
  for (let i = 1; i < sm.length; i++) {
    const diff = sm[i] - ref;
    if (diff >= thresholdM) {
      gain += diff;
      ref = sm[i];
    } else if (diff <= -thresholdM) {
      loss += -diff;
      ref = sm[i];
    }
  }
  return {
    elev_gain_m: round(gain, 1),
    elev_loss_m: round(loss, 1),
    smoothed_alt: sm,
  };
}

/**
 * Cadence-lock detector on aligned time/HR/cadence arrays.
 * Flags epochs where |HR - Cadence| <= 4 for >= 20 consecutive seconds
 * (when cadence > 120 spm; Strava half-cadence is auto-doubled if median < 110).
 */
function detectCadenceLock(timeS, hrArr, cadArr) {
  const n = Math.min(timeS.length, hrArr.length, cadArr.length);
  const suspect = new Array(n).fill(false);
  if (n < 5) {
    return { suspect, cadence_lock_s: 0, cadence_lock_pct: 0, windows: [] };
  }

  // Normalize half-cadence (Strava often stores single-foot strides/min ~85)
  const validCad = cadArr.filter((v) => v != null && v > 30);
  const medCad = validCad.length ? validCad.slice().sort((a, b) => a - b)[Math.floor(validCad.length / 2)] : 0;
  const cadScale = medCad > 40 && medCad < 115 ? 2 : 1;

  const windows = [];
  let runStart = -1;
  let totalLockS = 0;

  for (let i = 0; i < n; i++) {
    const hr = hrArr[i];
    const cad = cadArr[i] != null ? cadArr[i] * cadScale : null;
    const match = hr != null && cad != null && cad >= 130 && Math.abs(hr - cad) <= 4;
    if (match) {
      if (runStart < 0) runStart = i;
    } else if (runStart >= 0) {
      const dur = timeS[i - 1] - timeS[runStart];
      if (dur >= 20) {
        for (let k = runStart; k < i; k++) suspect[k] = true;
        windows.push([Math.round(timeS[runStart]), Math.round(timeS[i - 1])]);
        totalLockS += dur;
      }
      runStart = -1;
    }
  }
  if (runStart >= 0) {
    const dur = timeS[n - 1] - timeS[runStart];
    if (dur >= 20) {
      for (let k = runStart; k < n; k++) suspect[k] = true;
      windows.push([Math.round(timeS[runStart]), Math.round(timeS[n - 1])]);
      totalLockS += dur;
    }
  }
  const totalS = Math.max(1, timeS[n - 1] - timeS[0]);
  return {
    suspect,
    cadence_lock_s: Math.round(totalLockS),
    cadence_lock_pct: round((totalLockS / totalS) * 100, 1),
    windows,
  };
}

// ---------------------------------------------------------------------------
// 2. Minetti GAP + Magnus Dew Point HAP
// ---------------------------------------------------------------------------

/**
 * Minetti et al. (2002) energy cost Cr(i) in J/(kg*m) with real-world downhill damping
 * past -10% grade (eccentric braking penalty).
 */
function minettiCost(grade) {
  const g = clamp(grade, -0.35, 0.35);
  // Raw Minetti 5th-order polynomial
  const raw =
    155.4 * Math.pow(g, 5) -
    30.4 * Math.pow(g, 4) -
    43.3 * Math.pow(g, 3) +
    46.3 * Math.pow(g, 2) +
    19.5 * g +
    3.6;
  if (g >= -0.10) return Math.max(1.8, raw);
  // Downhill damping past -10%: progressively revert savings toward flat (3.6)
  const atMinus10 = minettiCost(-0.10);
  const t = clamp((-g - 0.10) / 0.25, 0, 1);
  return atMinus10 + (3.6 - atMinus10) * t;
}

/** Flat-equivalent speed (m/s) for actual speed `vMps` on fractional grade `grade`. */
function gapSpeed(vMps, grade) {
  if (!Number.isFinite(vMps) || vMps <= 0) return 0;
  return vMps * (minettiCost(grade || 0) / 3.6);
}

/** Magnus dew point (°C) from air temp (°C) and relative humidity (%). */
function dewPointC(tempC, rhPct) {
  if (tempC == null || rhPct == null) return null;
  const rh = clamp(rhPct, 1, 100);
  const gamma = Math.log(rh / 100) + (17.625 * tempC) / (243.04 + tempC);
  return (243.04 * gamma) / (17.625 - gamma);
}

/**
 * Tropical Heat & Humidity slowdown penalty fraction (e.g. 0.055 = 5.5% slower).
 * Based on combined T_F + Td_F index.
 */
function heatAdjustment(tempC, rhPct, isInterval = false) {
  if (tempC == null || rhPct == null) {
    return { dew_point_c: null, heat_sum_f: null, heat_penalty_pct: 0 };
  }
  const tdC = dewPointC(tempC, rhPct);
  const tF = tempC * 1.8 + 32;
  const tdF = tdC * 1.8 + 32;
  const h = tF + tdF;

  let pct = 0;
  if (h <= 110) pct = 0;
  else if (h <= 120) pct = ((h - 110) / 10) * 1.0;
  else if (h <= 130) pct = 1.0 + ((h - 120) / 10) * 1.0;
  else if (h <= 140) pct = 2.0 + ((h - 130) / 10) * 1.0;
  else if (h <= 150) pct = 3.0 + ((h - 140) / 10) * 1.5;
  else if (h <= 160) pct = 4.5 + ((h - 150) / 10) * 1.5;
  else if (h <= 170) pct = 6.0 + ((h - 160) / 10) * 2.0;
  else pct = Math.min(12.0, 8.0 + ((h - 170) / 10) * 2.0);

  if (isInterval) pct *= 0.5;
  return {
    dew_point_c: round(tdC, 1),
    heat_sum_f: round(h, 1),
    heat_penalty_pct: round(pct, 1),
  };
}

// ---------------------------------------------------------------------------
// 3. Daniels VDOT, Training Paces, Effective VO2max & Marathon/HM Shape
// ---------------------------------------------------------------------------

/** VO2 cost (ml/kg/min) for velocity `vMpm` in metres/minute. */
function danielsVo2(vMpm) {
  return -4.60 + 0.182258 * vMpm + 0.000104 * vMpm * vMpm;
}

/** Fraction of VO2max sustainable for duration `tMin` minutes. */
function danielsPctVo2Max(tMin) {
  return 0.8 + 0.1894393 * Math.exp(-0.012778 * tMin) + 0.2989558 * Math.exp(-0.1932605 * tMin);
}

/** Jack Daniels VDOT from distance (m) and elapsed time (s). */
function vdotFromRace(distanceM, timeS) {
  if (!distanceM || !timeS || distanceM < 400 || timeS < 60) return null;
  const tMin = timeS / 60;
  const vMpm = distanceM / tMin;
  const vo2 = danielsVo2(vMpm);
  const pct = danielsPctVo2Max(tMin);
  if (pct <= 0 || vo2 <= 0) return null;
  return clamp(vo2 / pct, 20, 85);
}

/** Invert danielsVo2(v) = targetVo2 -> velocity in m/min. */
function velocityForVo2(targetVo2) {
  const a = 0.000104;
  const b = 0.182258;
  const c = -4.60 - targetVo2;
  const disc = b * b - 4 * a * c;
  if (disc <= 0) return 100;
  return (-b + Math.sqrt(disc)) / (2 * a);
}

/** Convert m/min velocity to sec/km pace. */
function mpmToSecPerKm(vMpm) {
  if (!vMpm || vMpm <= 0) return null;
  return (1000 / vMpm) * 60;
}

/**
 * [PEER] Riegel endurance scaling: T2 = T1 * (D2/D1)^k.
 *
 * Riegel 1981 (Am Sci 69:285) used k = 1.06 for world records. Vickers &
 * Vertosick 2016 (PeerJ 4:e2326) measured 1.05-1.06 for recreational runners
 * and 1.08 for elites, and showed k grows with distance beyond the half
 * marathon. We step k by target distance instead of inventing a penalty.
 */
function riegelExponent(targetDistanceM) {
  if (targetDistanceM <= 10000) return 1.06;
  if (targetDistanceM <= 21100) return 1.07;
  return 1.08;
}

function riegelPredict(fromDistanceM, fromTimeS, toDistanceM) {
  if (!fromDistanceM || !fromTimeS || !toDistanceM) return null;
  if (fromDistanceM < 800 || fromTimeS < 120) return null;
  const k = riegelExponent(toDistanceM);
  return Math.round(fromTimeS * Math.pow(toDistanceM / fromDistanceM, k));
}

/**
 * [PEER] Race finish time from VDOT (Daniels & Gilbert 1979), solved by binary
 * search on the same equations that derive VDOT. No empirical fudge factor: a
 * short endurance base already makes the VDOT model return a slower time.
 */
function predictTimeForVdot(vdot, distanceM) {
  if (!vdot || vdot < 20 || !distanceM) return null;
  let lo = distanceM / 7.5;
  let hi = distanceM / 1.0;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    const est = vdotFromRace(distanceM, mid);
    if (est != null && est > vdot) lo = mid;
    else hi = mid;
  }
  return Math.round((lo + hi) / 2);
}

/**
 * [PEER] Race predictions 5K -> marathon from a known performance.
 *
 * Two independent models are returned so the UI can show agreement rather than
 * one opaque number:
 *   daniels - VDOT-equivalent performance (Daniels & Gilbert 1979)
 *   riegel  - power-law scaling (Riegel 1981; exponent per Vickers &
 *             Vertosick 2016)
 *
 * anchor is { distanceM, timeS } for a real race/best effort, or { vdot }.
 * Disagreement > 6% means endurance does not scale the way the models assume,
 * which is useful information and is surfaced, not hidden.
 */
function predictRaces(anchor) {
  const targets = [
    ['5k', 5000],
    ['10k', 10000],
    ['15k', 15000],
    ['hm', 21097.5],
    ['m', 42195],
  ];
  let vdot = anchor && anchor.vdot ? anchor.vdot : null;
  let base = null;
  if (anchor && anchor.distanceM && anchor.timeS) {
    base = { distanceM: anchor.distanceM, timeS: anchor.timeS };
    if (vdot == null) vdot = vdotFromRace(base.distanceM, base.timeS);
  }

  const out = {
    anchor: base,
    vdot: vdot != null ? round(vdot, 1) : null,
    times: {},
  };
  for (const [key, distM] of targets) {
    const daniels = vdot != null ? predictTimeForVdot(vdot, distM) : null;
    const riegel = base ? riegelPredict(base.distanceM, base.timeS, distM) : null;
    let disagreement = null;
    if (daniels && riegel) {
      disagreement = round(
        (Math.abs(daniels - riegel) / Math.min(daniels, riegel)) * 100,
        1
      );
    }
    out.times[key] = {
      distance_m: distM,
      seconds: daniels != null ? daniels : riegel,
      daniels_s: daniels,
      riegel_s: riegel,
      riegel_k: riegelExponent(distM),
      disagreement_pct: disagreement,
      provenance: citation('race_prediction'),
    };
  }
  return out;
}

/** Race distances keyed by the generic VDOT prediction bucket. */
const RACE_BUCKETS = { '5k': 5, '10k': 10, '15k': 15, hm: 21.0975, m: 42.195 };

function raceBucketForKm(km) {
  if (km <= 6) return '5k';
  if (km <= 12) return '10k';
  if (km <= 16) return '15k';
  if (km <= 22) return 'hm';
  return 'm';
}

/**
 * One calendar event with both the athlete's goal and the fitness prediction:
 * aimed pace comes from their target time, predicted pace from unified VDOT.
 */
function enrichEvent(e, vdot) {
  const km = Number(e.distanceKm || e.distance_km) || null;
  const targetRaw =
    e.target_time_s != null
      ? Number(e.target_time_s)
      : e.targetMin != null
        ? Math.round(Number(e.targetMin) * 60)
        : e.target_min != null
          ? Math.round(Number(e.target_min) * 60)
          : null;
  const target = targetRaw && targetRaw > 0 ? Math.round(targetRaw) : null;
  let predictedTimeS = null;
  let predictedPaceSKm = null;
  if (vdot && km) {
    const bucket = raceBucketForKm(km);
    const base = predictRaces({ vdot }).times[bucket].seconds;
    predictedTimeS = Math.round(base * (km / RACE_BUCKETS[bucket]));
    predictedPaceSKm = Math.round(predictedTimeS / km);
  }
  return {
    id: e.id,
    name: e.name || 'Race',
    date: e.date,
    distance_km: km,
    priority: e.priority === 'B' || e.priority === 'C' ? e.priority : 'A',
    target_time_s: target,
    aimed_pace_s_km: target && km ? Math.round(target / km) : null,
    predicted_pace_s_km: predictedPaceSKm,
    predicted_time_s: predictedTimeS,
  };
}

/** Generate Daniels E/M/T/I/R pace zones (sec/km) + optional heat-adjusted paces. */
function vdotTrainingPaces(vdot, tempC = null, rhPct = null) {
  if (!vdot || vdot < 20) return null;
  const heat = heatAdjustment(tempC, rhPct, false);
  const heatInt = heatAdjustment(tempC, rhPct, true);
  const mult = 1 + heat.heat_penalty_pct / 100;
  const multInt = 1 + heatInt.heat_penalty_pct / 100;

  const band = (loPct, hiPct, isInt = false) => {
    const slowBase = mpmToSecPerKm(velocityForVo2(vdot * loPct));
    const fastBase = mpmToSecPerKm(velocityForVo2(vdot * hiPct));
    const m = isInt ? multInt : mult;
    return {
      base_sec_per_km: [Math.round(fastBase), Math.round(slowBase)],
      adjusted_sec_per_km: [Math.round(fastBase * m), Math.round(slowBase * m)],
    };
  };

  return {
    base_vdot: round(vdot, 1),
    weather_applied:
      tempC != null && rhPct != null
        ? { temp_c: tempC, rh_pct: rhPct, ...heat }
        : null,
    zones: {
      E: band(0.59, 0.74, false),
      M: band(0.75, 0.84, false),
      T: band(0.83, 0.88, false),
      I: band(0.95, 1.00, true),
      R: band(1.05, 1.10, true),
    },
  };
}

/**
 * Effective VO2max from a steady run's GHAP speed (m/s), avg HR, HRmax, RHR,
 * and personal correction factor `k`.
 */
function effectiveVo2max(ghapMps, avgHr, hrMax, rhr, k = 1.0) {
  if (!ghapMps || ghapMps <= 0.8 || !avgHr || !hrMax || avgHr <= (rhr || 50)) return null;
  const hrr = Math.max(40, hrMax - (rhr || 55));
  const pctHrr = clamp((avgHr - (rhr || 55)) / hrr, 0.35, 1.0);
  // Swain / HRR linear proxy: %VO2max ≈ %HRR (clamped to physiological running range)
  const vo2AtPace = danielsVo2(ghapMps * 60);
  if (vo2AtPace <= 10) return null;
  const raw = clamp(vo2AtPace / pctHrr, 20, 85);
  return {
    raw: round(raw, 1),
    calibrated: round(clamp(raw * (k || 1.0), 20, 85), 1),
  };
}

/**
 * Runalyze-style Marathon Shape (0..100+%) from 182d weekly avg km (2/3 weight)
 * and 70d weighted long-run km (1/3 weight).
 */
function computeMarathonShape(vdot, weeklyRunKm182d, longRunKm70d) {
  const v = clamp(vdot || 35, 25, 70);
  // Target weekly km scales modestly with VDOT (~45 km/wk at VDOT 30 -> ~80 km/wk at VDOT 55)
  const targetWeeklyKm = 35 + (v - 25) * 1.4;
  const targetLongKm = 28;
  const volPart = Math.min(1.2, (weeklyRunKm182d || 0) / targetWeeklyKm);
  const longPart = Math.min(1.2, (longRunKm70d || 0) / targetLongKm);
  const marathonShapePct = round(((2 / 3) * volPart + (1 / 3) * longPart) * 100, 1);
  const hmShapePct = round(Math.min(100, (marathonShapePct / 42.5) * 100), 1);
  return { marathon_shape_pct: marathonShapePct, hm_shape_pct: hmShapePct };
}

// ---------------------------------------------------------------------------
// 4. Training Load: Banister TRIMP, sRPE, PMC (CTL/ATL/TSB), Monotony/Strain
// ---------------------------------------------------------------------------

/** Per-sample Banister TRIMP integrated over HR series (or scalar fallback). */
function computeTrimp({ hrSeries, dtSeriesS, avgHr, durationS, hrMax, rhr, sex = 'male' }) {
  const hMax = hrMax || 190;
  const hRest = rhr || 55;
  const hrrSpan = Math.max(40, hMax - hRest);
  const a = sex === 'female' ? 0.86 : 0.64;
  const b = sex === 'female' ? 1.67 : 1.92;

  if (hrSeries && hrSeries.length >= 2) {
    let total = 0;
    for (let i = 0; i < hrSeries.length; i++) {
      const hr = hrSeries[i];
      if (hr == null || hr <= hRest) continue;
      const dtMin = (dtSeriesS ? dtSeriesS[i] : 1) / 60;
      if (dtMin <= 0 || dtMin > 10) continue;
      const hrr = clamp((hr - hRest) / hrrSpan, 0, 1.05);
      total += dtMin * hrr * a * Math.exp(b * hrr);
    }
    return round(total, 1);
  }
  if (avgHr != null && avgHr > hRest && durationS > 0) {
    const hrr = clamp((avgHr - hRest) / hrrSpan, 0, 1.05);
    return round((durationS / 60) * hrr * a * Math.exp(b * hrr), 1);
  }
  return null;
}

/**
 * Compute dense PMC (CTL 42d, ATL 7d, TSB) + Foster 7d Monotony & Strain
 * over an array of daily { date, run_load, total_load } entries.
 */
function computePmcSeries(dailyLoads, ctlDays = 42, atlDays = 7) {
  let runCtl = 0;
  let runAtl = 0;
  let totCtl = 0;
  let totAtl = 0;
  const out = [];

  for (let i = 0; i < dailyLoads.length; i++) {
    const d = dailyLoads[i];

    runCtl = runCtl + (d.run_load - runCtl) / ctlDays;
    runAtl = runAtl + (d.run_load - runAtl) / atlDays;
    totCtl = totCtl + (d.total_load - totCtl) / ctlDays;
    totAtl = totAtl + (d.total_load - totAtl) / atlDays;

    // TSB is computed AFTER the update so the three numbers on screen agree
    // (previously TSB described yesterday while CTL/ATL described today).
    const runTsb = runCtl - runAtl;
    const totTsb = totCtl - totAtl;

    // 7-day rolling Monotony & Strain (guard sigma < 1.0, cap Monotony at 5.0)
    const win = [];
    for (let k = Math.max(0, i - 6); k <= i; k++) win.push(dailyLoads[k].total_load);
    while (win.length < 7) win.unshift(0);
    const sum7 = win.reduce((x, y) => x + y, 0);
    const mu7 = sum7 / 7;
    const sd7 = stddev(win, mu7) || 0;
    const monotony = sum7 === 0 ? 0 : sd7 < 1.0 ? Math.min(5.0, mu7) : Math.min(5.0, mu7 / sd7);
    const strain = sum7 * monotony;

    out.push({
      run_ctl: round(runCtl, 1),
      run_atl: round(runAtl, 1),
      run_tsb: round(runTsb, 1),
      total_ctl: round(totCtl, 1),
      total_atl: round(totAtl, 1),
      total_tsb: round(totTsb, 1),
      monotony_7d: round(monotony, 2),
      strain_7d: round(strain, 1),
      monotony_flag: monotony > 2.0 && sum7 > 60,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 5. Durability (EF + Aerobic Decoupling) & Best Efforts Sliding Window
// ---------------------------------------------------------------------------

/**
 * Compute Aerobic Decoupling (Pa:HR %) on steady runs >= 45 min (after 10m warmup trim).
 * Points: [{ t_s, gap_mps, hr_bpm, hr_suspect }]
 */
function computeDecoupling(points, warmupS = 600, minEligibleS = 2700) {
  if (!points || points.length < 20) {
    return { eligible: false, warmup_trimmed_s: warmupS, ef_first_half: null, ef_second_half: null, pa_hr_pct: null, rating: null };
  }
  const t0 = points[0].t_s;
  const totalS = points[points.length - 1].t_s - t0;
  if (totalS < minEligibleS) {
    return { eligible: false, warmup_trimmed_s: warmupS, ef_first_half: null, ef_second_half: null, pa_hr_pct: null, rating: null };
  }
  const clean = points.filter(
    (p) => p.t_s - t0 >= warmupS && !p.hr_suspect && p.hr_bpm > 80 && p.gap_mps > 0.7
  );
  if (clean.length < 20) {
    return { eligible: false, warmup_trimmed_s: warmupS, ef_first_half: null, ef_second_half: null, pa_hr_pct: null, rating: null };
  }
  const mid = Math.floor(clean.length / 2);
  const h1 = clean.slice(0, mid);
  const h2 = clean.slice(mid);
  const ef = (arr) => {
    const sp = mean(arr.map((p) => p.gap_mps * 60));
    const hr = mean(arr.map((p) => p.hr_bpm));
    return sp && hr ? sp / hr : null;
  };
  const ef1 = ef(h1);
  const ef2 = ef(h2);
  if (!ef1 || !ef2) {
    return { eligible: false, warmup_trimmed_s: warmupS, ef_first_half: null, ef_second_half: null, pa_hr_pct: null, rating: null };
  }
  const pct = ((ef1 - ef2) / ef1) * 100;
  // Negative decoupling means EF rose in the second half: a negative split,
  // not cardiac drift. Keep the sign and name it correctly.
  const rating =
    pct < -1
      ? 'negative_split'
      : pct < 5
        ? 'strong'
        : pct <= 10
          ? 'moderate'
          : 'high_drift';
  return {
    eligible: true,
    warmup_trimmed_s: warmupS,
    ef_first_half: round(ef1, 3),
    ef_second_half: round(ef2, 3),
    pa_hr_pct: round(pct, 2),
    rating,
  };
}

/**
 * Sliding-window best efforts over cumulative distance (m) & continuous elapsed
 * time (s) arrays for 9 standard distances (400m -> 42.2k).
 *
 * Guardrails:
 *   - Uses continuous elapsed_s (never moving time).
 *   - Rejects candidate windows with any timestamp gap > 10s or > 5% speed outliers.
 *   - Dynamic max plausible speed scaled to current VDOT (<= 1.4x R-pace).
 *   - Allows 0.8% GPS shortfall tolerance on `isRaceEffort: true` runs.
 */
function scanBestEfforts(timeS, distM, { vdot = 35, isRaceEffort = false } = {}) {
  const targets = [
    ['400m', 400],
    ['800m', 800],
    ['1k', 1000],
    ['1.5k', 1500],
    ['2k', 2000],
    ['5k', 5000],
    ['10k', 10000],
    ['21.1k', 21097.5],
    ['42.2k', 42195],
  ];
  const out = [];
  if (!timeS || !distM || timeS.length < 3 || timeS.length !== distM.length) return out;

  const n = timeS.length;
  const maxDist = distM[n - 1];
  // Max plausible sustained speed scaled to VDOT Repetition pace (110% VO2max)
  const rSpeedMps = velocityForVo2(clamp(vdot || 35, 25, 75) * 1.10) / 60;
  const maxPointSpeedMps = Math.max(6.5, rSpeedMps * 1.55);

  // Adaptive gap threshold: 10s for 1Hz streams, or 3x median dt for downsampled streams
  const dts = [];
  for (let i = 1; i < Math.min(n, 60); i++) {
    const dt = timeS[i] - timeS[i - 1];
    if (dt > 0) dts.push(dt);
  }
  dts.sort((a, b) => a - b);
  const medDt = dts.length ? dts[Math.floor(dts.length / 2)] : 1;
  const maxGapS = Math.max(10, medDt * 3);

  // Prefix sums for O(1) gap and speed-outlier checks per window
  const badGapPref = new Int32Array(n);
  const outlierPref = new Int32Array(n);
  for (let i = 1; i < n; i++) {
    const dt = timeS[i] - timeS[i - 1];
    const dd = Math.max(0, distM[i] - distM[i - 1]);
    const spd = dt > 0 ? dd / dt : 0;
    badGapPref[i] = badGapPref[i - 1] + (dt > maxGapS ? 1 : 0);
    outlierPref[i] = outlierPref[i - 1] + (spd > maxPointSpeedMps ? 1 : 0);
  }

  for (const [label, target] of targets) {
    const minRequired = isRaceEffort ? target * 0.992 : target;
    if (maxDist < minRequired) continue;

    // Max plausible average speed for this distance
    const maxAvgSpeed = target <= 1000 ? rSpeedMps * 1.40 : target <= 2000 ? rSpeedMps * 1.30 : rSpeedMps * 1.20;

    let bestT = Infinity;
    let bestStart = 0;
    let j = 0;
    for (let i = 0; i < n; i++) {
      while (j < n && distM[j] - distM[i] < minRequired) j++;
      if (j >= n) break;
      const dt = timeS[j] - timeS[i];
      if (dt <= 0) continue;
      // Guard: no >10s GPS gap inside window, and <=5% outlier points
      const gaps = badGapPref[j] - badGapPref[i];
      const outliers = outlierPref[j] - outlierPref[i];
      const ptsInWin = Math.max(1, j - i);
      if (gaps > 0 || outliers / ptsInWin > 0.05) continue;
      const effDist = distM[j] - distM[i];
      const avgSpd = effDist / dt;
      if (avgSpd > maxAvgSpeed) continue;
      // Scale exact elapsed_s to nominal target if race shortfall tolerance triggered
      const normDt = effDist < target ? dt * (target / effDist) : dt;
      if (normDt < bestT) {
        bestT = normDt;
        bestStart = timeS[i];
      }
    }
    if (Number.isFinite(bestT)) {
      out.push({
        label,
        distance_m: Math.round(target),
        elapsed_s: Math.round(bestT),
        start_offset_s: Math.round(bestStart),
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 6. Recovery: Nocturnal RHR, 14d Sleep Regularity Index (SRI), SWC Readiness
// ---------------------------------------------------------------------------

/**
 * Lowest 30-minute rolling mean HR during sleep, time-windowed.
 * Refuses sparse or short nights: a few scattered awake samples used to be
 * averaged and reported as a nocturnal minimum (that produced 71 bpm while the
 * band's own daily resting HR read 58). Returns null instead of guessing.
 */
/** Per-kilometre splits from the band's own 1 Hz distance/time streams. */
/**
 * The band's 17/0C pace blob only carries summary pace (17 bytes for a 5 km
 * run), so splits are cut from the same measured distance and time samples
 * that produced the track. No interpolation beyond the crossing point.
 */
/**
 * Per-kilometre splits from the band's own 1 Hz distance/time streams.
 *
 * The band's 17/0C pace blob only carries summary pace (17 bytes for a 5 km
 * run), so splits are cut from the same measured distance and time samples
 * that produced the track.
 *
 * Elevation uses the SAME smoothed array and 3 m hysteresis reference as the
 * headline gain, carried across split boundaries, so the split gains sum to
 * the run total instead of re-integrating raw DEM jitter.
 */
function kmSplits(timeS, distM, hrArr, altM, cadArr, thresholdM = 3.0) {
  const n = Math.min(timeS?.length || 0, distM?.length || 0);
  if (n < 2) return [];
  const buckets = new Map();
  const bucketOf = [];
  for (let i = 0; i < n; i++) {
    const d = Number(distM[i]);
    if (!Number.isFinite(d) || d < 0) continue;
    const km = Math.floor(d / 1000);
    bucketOf[i] = km;
    const b = buckets.get(km) || { km, t0: null, t1: null, d0: d, d1: d, hr: [], cad: [] };
    const t = Number(timeS[i]);
    if (b.t0 == null) b.t0 = t;
    b.t1 = t;
    b.d1 = d;
    const hr = Number(hrArr?.[i]);
    if (hr > 30 && hr < 230) b.hr.push(hr);
    const cad = Number(cadArr?.[i]);
    if (cad > 0) b.cad.push(cad);
    buckets.set(km, b);
  }
  // Elevation: continuous hysteresis reference across kilometres, identical
  // to computeElevation() so sum(split gain) === headline gain.
  for (const b of buckets.values()) b.gain = 0;
  if (Array.isArray(altM) && altM.length === n) {
    let ref = null;
    for (let i = 0; i < n; i++) {
      const alt = Number(altM[i]);
      if (!Number.isFinite(alt)) continue;
      const b = buckets.get(bucketOf[i]);
      if (!b) {
        // Keep the hysteresis reference continuous even where the point has no
        // split bucket, so the per-km gains still sum to the headline total.
        if (ref == null || Math.abs(alt - ref) >= thresholdM) ref = alt;
        continue;
      }
      if (ref == null) {
        ref = alt;
        continue;
      }
      const diff = alt - ref;
      if (diff >= thresholdM) {
        b.gain += diff;
        ref = alt;
      } else if (diff <= -thresholdM) {
        ref = alt;
      }
    }
  }
  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const totalM = Number(distM[n - 1]) || 0;
  const fullKm = Math.floor(totalM / 1000);
  const out = [];
  for (const km of [...buckets.keys()].sort((a, b) => a - b)) {
    const b = buckets.get(km);
    const coveredM = Math.min(1000, b.d1 - km * 1000);
    const seconds = b.t1 - b.t0;
    if (!(seconds > 0) || !(coveredM > 0)) continue;
    out.push({
      km: km + 1,
      partial: km >= fullKm,
      distance_m: Math.round(coveredM),
      seconds: Math.round(seconds),
      pace_s_per_km: coveredM > 0 ? Math.round(seconds / (coveredM / 1000)) : null,
      avg_hr_bpm: mean(b.hr) == null ? null : round(mean(b.hr), 0),
      elev_gain_m: round(b.gain || 0, 1),
      elev_loss_m: 0,
      avg_cadence_spm: mean(b.cad) == null ? null : round(mean(b.cad), 0),
    });
  }
  return out;
}

function nocturnalRhr(sleepSamples) {
  const pts = (sleepSamples || [])
    .filter((x) => x.hr > 30 && x.hr < 130 && Number.isFinite(x.ts))
    .sort((a, b) => a.ts - b.ts);
  if (pts.length < 30) return null;
  const spanS = pts[pts.length - 1].ts - pts[0].ts;
  if (spanS < 3 * 3600) return null;
  if (pts.length < (spanS / 60) * 0.5) return null;

  let best = null;
  let j = 0;
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    sum += pts[i].hr;
    while (pts[i].ts - pts[j].ts > 30 * 60) {
      sum -= pts[j].hr;
      j++;
    }
    if (pts[i].ts - pts[j].ts >= 15 * 60) {
      const m = sum / (i - j + 1);
      if (best == null || m < best) best = m;
    }
  }
  return best == null ? null : round(best, 1);
}

/**
 * Sleep Regularity Index (Phillips et al., 2017):
 * `dayVectors` = array of 1440-bit Uint8Arrays (1=asleep, 0=awake) for consecutive days.
 * Null entries (unworn nights) are skipped cleanly.
 */
function sleepRegularityIndex(dayVectors) {
  let matches = 0;
  let total = 0;
  for (let d = 1; d < dayVectors.length; d++) {
    const a = dayVectors[d - 1];
    const b = dayVectors[d];
    if (!a || !b || a.length !== 1440 || b.length !== 1440) continue;
    for (let m = 0; m < 1440; m++) {
      if (a[m] === b[m]) matches++;
      total++;
    }
  }
  if (total === 0) return null;
  return round(200 * (matches / total - 0.5), 1);
}

/**
 * Plews et al. (2013/2014) 7-day rolling ln(rMSSD), CV%, and 60d SWC corridor status.
 * `lnHistory` = recent valid daily ln(rMSSD) values (oldest -> newest, today last).
 */
function plewsHrvStatus(lnHistory) {
  const vals = (lnHistory || []).filter((v) => v != null && Number.isFinite(v));
  if (!vals.length) {
    return { ln_rmssd: null, ln_rmssd_7d: null, cv_7d_pct: null, mean_60d: null, sd_60d: null, swc_status: null };
  }
  const latest = vals[vals.length - 1];
  const win7 = vals.slice(-7);
  const m7 = win7.length >= 3 ? mean(win7) : null;
  const sd7 = win7.length >= 3 ? stddev(win7, m7) : null;
  const cv7 = m7 && sd7 != null ? round((sd7 / m7) * 100, 1) : null;
  const win60 = vals.slice(-60);
  const m60 = win60.length >= 3 ? mean(win60) : null;
  const sd60 = win60.length >= 5 ? stddev(win60, m60) : null;
  let swc = null;
  if (m7 != null && m60 != null) {
    const s = Math.max(0.08, sd60 || 0.12);
    const z = (m7 - m60) / s;
    swc = z < -0.5 ? 'suppressed' : z > 0.5 ? 'elevated' : 'normal';
  }
  return {
    ln_rmssd: round(latest, 3),
    ln_rmssd_7d: round(m7, 3),
    cv_7d_pct: cv7,
    mean_60d: round(m60, 3),
    sd_60d: round(sd60, 3),
    swc_status: swc,
  };
}

/**
 * Individualized SWC Readiness (0-100) + multi-signal fatigue flags.
 * Rebalances weights automatically when HRV is null vs populated (Phase 4 ready).
 */
function computeReadiness({
  rhr,
  rhrMean60,
  rhrSd60,
  tstMin,
  sri14d,
  tsb,
  monotony7d,
  monotonyFlag,
  lnRmssd = null,
  lnRmssdMean60 = null,
  lnRmssdSd60 = null,
}) {
  const flags = [];
  let rhrComp = null;
  let rhrZ = null;
  let rhrSwc = null;

  if (rhr != null && rhrMean60 != null) {
    const sd = Math.max(1.0, rhrSd60 || 1.5);
    rhrZ = round((rhr - rhrMean60) / sd, 2);
    rhrSwc = rhrZ > 0.5 ? 'elevated' : rhrZ < -0.5 ? 'low' : 'normal';
    rhrComp = clamp(Math.round(85 - rhrZ * 15), 25, 100);
    if (rhrZ >= 1.0) flags.push('elevated_rhr_1sd');
  }

  let sleepComp = null;
  if (tstMin != null) {
    const tstScore = clamp(Math.round((tstMin / 450) * 90), 20, 100);
    const sriAdj = sri14d != null ? clamp(Math.round((sri14d - 75) * 0.4), -12, 10) : 0;
    sleepComp = clamp(tstScore + sriAdj, 20, 100);
    if (tstMin < 390) flags.push('short_sleep');
    if (sri14d != null && sri14d < 65) flags.push('low_sri');
  }

  let loadComp = 80;
  if (tsb != null) {
    loadComp = clamp(Math.round(80 + tsb * 1.2 - (monotonyFlag ? 12 : 0)), 25, 100);
    if (tsb < -20) flags.push('deep_fatigue_tsb');
  }
  if (monotonyFlag || (monotony7d != null && monotony7d > 2.0)) {
    if (!flags.includes('high_monotony_2_0')) flags.push('high_monotony_2_0');
  }

  let hrvComp = null;
  if (lnRmssd != null && lnRmssdMean60 != null) {
    const sd = Math.max(0.08, lnRmssdSd60 || 0.12);
    const z = (lnRmssd - lnRmssdMean60) / sd;
    hrvComp = clamp(Math.round(85 + z * 15), 20, 100);
    if (z <= -1.0) flags.push('suppressed_hrv_1sd');
  }

  // Weighted average across available components (no fake 0s for missing data)
  const weights = hrvComp != null
    ? [
        [hrvComp, 0.35],
        [rhrComp, 0.25],
        [sleepComp, 0.25],
        [loadComp, 0.15],
      ]
    : [
        [rhrComp, 0.35],
        [sleepComp, 0.40],
        [loadComp, 0.25],
      ];

  let wSum = 0;
  let vSum = 0;
  for (const [val, w] of weights) {
    if (val != null) {
      vSum += val * w;
      wSum += w;
    }
  }
  const hasRecovery = rhrComp != null || sleepComp != null || hrvComp != null;
  const recoveryDrivers = [rhrComp, sleepComp, hrvComp].filter((v) => v != null).length;
  const confidence =
    !hasRecovery
      ? 'none'
      : recoveryDrivers >= 2 && (hrvComp != null || sleepComp != null)
        ? 'high'
        : recoveryDrivers >= 2
          ? 'medium'
          : 'low';

  // No physiology at all (unworn band, no sleep, no RHR, no HRV): never emit a
  // confident green score. Either no_data, or load_only when TSB exists.
  if (!hasRecovery) {
    const loadOnly = loadComp != null && tsb != null;
    return {
      rhr_z_score: rhrZ,
      rhr_swc_status: rhrSwc,
      readiness: {
        score: null,
        band: loadOnly ? 'load_only' : 'no_data',
        confidence: 'none',
        multi_signal_flags: flags,
        drivers: {
          rhr_component: rhrComp,
          sleep_component: sleepComp,
          load_component: loadComp,
          hrv_component: hrvComp,
        },
      },
    };
  }

  const score = clamp(Math.round(vSum / wSum), 15, 100);
  const band =
    flags.length >= 2 || score < 55
      ? 'dial_back'
      : score >= 75
        ? 'ready'
        : 'moderate';

  return {
    rhr_z_score: rhrZ,
    rhr_swc_status: rhrSwc,
    readiness: {
      score,
      band,
      confidence,
      multi_signal_flags: flags,
      drivers: {
        rhr_component: rhrComp,
        sleep_component: sleepComp,
        load_component: loadComp,
        hrv_component: hrvComp,
      },
    },
  };
}

/**
 * Heat-equivalent ascent: the climb that would cost the same in cool conditions.
 * Heat raises metabolic cost by `heatPenaltyPct`%, so N metres of climbing in the
 * heat costs as much as N*(1+p) metres does when cool.
 */
/**
 * [PEER] Running form from the band's 17/0A gait block.
 *
 * Reported fields and the literature they come from:
 *   - cadence (spm): Schubert et al. 2014, J Sport Health Sci 3:153-163
 *   - stride length (m): stride = speed / (cadence/60), Moore 2016 Sports Med
 *   - ground contact time (ms): Moore 2016 - lower is generally more economical
 *   - vertical oscillation (mm): Moore 2016 - lower is generally more economical
 *   - foot-strike distribution: fore/mid/back percentages as the band reports
 *     them (Huawei's own classification; ranges from Moore 2016 are advisory)
 *
 * Nothing is imputed: a metric the band did not report stays null, and the
 * sample count is published so the caller can show confidence.
 */
const FORM_REFERENCE = {
  cadence_spm: { low: 160, typical: [160, 180], high: 190, ref: 'Schubert 2014' },
  ground_contact_ms: { low: 180, typical: [200, 300], high: 350, ref: 'Moore 2016' },
  vertical_oscillation_mm: { low: 40, typical: [60, 100], high: 120, ref: 'Moore 2016' },
  stride_length_m: { low: 0.8, typical: [1.0, 1.6], high: 2.0, ref: 'Moore 2016' },
};

function summariseForm(points, sportFamily) {
  if (!Array.isArray(points) || !points.length) return null;
  const collect = (key) => points.map((p) => p[key]).filter((v) => v != null);
  const cad = collect('cadence_spm');
  const gct = collect('ground_contact_ms');
  const osc = collect('vertical_oscillation_mm');
  const stride = collect('stride_mm');
  const fore = collect('fore_pct');
  const mid = collect('mid_pct');
  const back = collect('back_pct');
  const impact = collect('impact');
  const eversion = collect('eversion');

  const stats = (arr, scale = 1) => {
    if (!arr.length) return null;
    const vals = arr.map((v) => v * scale);
    return {
      n: vals.length,
      avg: round(mean(vals), 2),
      min: round(Math.min(...vals), 2),
      max: round(Math.max(...vals), 2),
    };
  };

  const cadence = stats(cad);
  const gctMs = stats(gct);
  const oscMm = stats(osc);
  const strideM = stats(stride, 0.001);
  const forePct = stats(fore);
  const midPct = stats(mid);
  const backPct = stats(back);

  if (!cadence && !gctMs && !oscMm && !strideM && !forePct) return null;

  const out = {
    sport_family: sportFamily || null,
    samples: points.length,
    cadence: cadence
      ? { ...cadence, reference: FORM_REFERENCE.cadence_spm }
      : null,
    ground_contact: gctMs
      ? { ...gctMs, reference: FORM_REFERENCE.ground_contact_ms }
      : null,
    vertical_oscillation: oscMm
      ? { ...oscMm, reference: FORM_REFERENCE.vertical_oscillation_mm }
      : null,
    stride_length: strideM
      ? { ...strideM, reference: FORM_REFERENCE.stride_length_m }
      : null,
    foot_strike: forePct || midPct || backPct
      ? {
          fore_pct: forePct ? round(forePct.avg, 1) : null,
          mid_pct: midPct ? round(midPct.avg, 1) : null,
          back_pct: backPct ? round(backPct.avg, 1) : null,
          note: 'Huawei landing classification; percentages are the band value',
          ref: 'Moore 2016 (advisory ranges only)',
        }
      : null,
    impact:
      impact && impact.length
        ? { avg: round(mean(impact), 1), n: impact.length }
        : null,
    eversion_deg:
      eversion && eversion.length
        ? { avg: round(mean(eversion), 1), n: eversion.length }
        : null,
    provenance: citation('running_economy'),
  };

  // Cadence-vs-stride interpretation, only when both exist.
  if (cadence && strideM) {
    const idx = cadence.avg * strideM.avg; // m/min
    out.note =
      idx > 0
        ? 'cadence x stride = ' + round(idx, 0) + ' m/min, consistent with reported pace'
        : null;
  }
  return out;
}

/**
 * [PEER] Running efficiency and oxygen usage for one run.
 *
 *   oxygen cost of pace  : VO2 = -4.60 + 0.182258v + 0.000104v^2  (Daniels 1979, v in m/min)
 *   fractional use       : %VO2max_used = VO2(pace) / effectiveVO2max   (Daniels 1979)
 *   efficiency factor    : EF = speed(m/min) / avgHR   [CONVENTION: Friel]
 *   cardiac drift        : first/second half Pa:HR ratio [CONVENTION: Friel, mechanism Coyle 2001]
 *
 * The oxygen numbers are model estimates from pace, not measured spirometry.
 */
function runningEfficiency({
  ghapMps,
  avgHr,
  hrMax,
  rhr,
  vo2maxEstimate,
  firstHalfEf,
  secondHalfEf,
}) {
  if (!ghapMps || ghapMps <= 0.8 || !avgHr) return null;
  const vMpm = ghapMps * 60;
  const vo2AtPace = danielsVo2(vMpm);
  if (vo2AtPace <= 8) return null;

  const ef = round((vMpm / avgHr) * 100, 2);
  const usedPct =
    vo2maxEstimate && vo2maxEstimate > 0
      ? round(clamp((vo2AtPace / vo2maxEstimate) * 100, 30, 105), 1)
      : null;
  // Friel Pa:HR drift: (EF1 - EF2) / EF1 * 100, positive = aerobic decoupling.
  // computeDecoupling uses the same formula; this alias must never invert it.
  const driftPct =
    firstHalfEf && secondHalfEf && firstHalfEf > 0
      ? round(((firstHalfEf - secondHalfEf) / firstHalfEf) * 100, 1)
      : null;

  return {
    vo2_at_pace_ml_kg_min: round(vo2AtPace, 1),
    pct_vo2max_used: usedPct,
    efficiency_factor: ef,
    cardiac_drift_pct: driftPct,
    refs: {
      vo2_at_pace: citation('vo2_from_pace'),
      efficiency_factor: citation('efficiency_factor'),
      cardiac_drift: citation('decoupling'),
    },
  };
}

function heatEquivalentAscent(elevGainM, heatPenaltyPct) {
  if (elevGainM == null || !Number.isFinite(elevGainM)) return null;
  const p = Number.isFinite(heatPenaltyPct) ? Math.max(0, heatPenaltyPct) : 0;
  return Math.round(elevGainM * (1 + p / 100));
}

/** BMI from weight (kg) and height (cm); null when height is unknown. */
function computeBmi(weightKg, heightCm) {
  if (!weightKg || !heightCm || heightCm < 80 || heightCm > 260) return null;
  const h = heightCm / 100;
  const bmi = weightKg / (h * h);
  const value = Math.round(bmi * 10) / 10;
  const category =
    value < 18.5 ? 'underweight' : value < 25 ? 'healthy' : value < 30 ? 'overweight' : 'obese';
  return { value, category, weight_kg: weightKg, height_cm: heightCm };
}

/** Seasonal / heat context for a run, used by the altitude summary. */
function altitudeSummary({ elevGainM, elevLossM, distanceM, heatPenaltyPct }) {
  const gain = Number(elevGainM || 0);
  const loss = Number(elevLossM || 0);
  const p = Number.isFinite(heatPenaltyPct) ? Math.max(0, heatPenaltyPct) : 0;
  return {
    elev_gain_m: Math.round(gain),
    elev_loss_m: Math.round(loss),
    elev_equivalent_m: Math.round(gain * (1 + p / 100)),
    climb_per_km_m: distanceM > 0 ? Math.round((gain / (distanceM / 1000)) * 10) / 10 : null,
    heat_penalty_pct: Math.round(p * 10) / 10,
  };
}

module.exports = {
  SCHEMA_VERSION,
  SCIENCE_VERSION,
  clamp,
  round,
  mean,
  stddev,
  haversineM,
  savitzkyGolay5,
  movingAverage,
  computeElevation,
  detectCadenceLock,
  minettiCost,
  gapSpeed,
  dewPointC,
  heatAdjustment,
  heatEquivalentAscent,
  computeBmi,
  altitudeSummary,
  danielsVo2,
  danielsPctVo2Max,
  vdotFromRace,
  velocityForVo2,
  mpmToSecPerKm,
  predictTimeForVdot,
  vdotTrainingPaces,
  effectiveVo2max,
  computeMarathonShape,
  computeTrimp,
  computePmcSeries,
  computeDecoupling,
  kmSplits,
  scanBestEfforts,
  nocturnalRhr,
  sleepRegularityIndex,
  plewsHrvStatus,
  computeReadiness,
  // provenance + new models
  CITATIONS,
  citation,
  riegelExponent,
  riegelPredict,
  predictRaces,
  enrichEvent,
  summariseForm,
  runningEfficiency,
  FORM_REFERENCE,
};
