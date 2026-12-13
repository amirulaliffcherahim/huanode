/**
 * Fitness percentile report: VO2max, BMI and race-speed for one person.
 *
 * Every number here comes from published reference data. Nothing is invented:
 * when a population lacks a published distribution (Malaysian VO2max and
 * Malaysian race times), the field is null with a reason instead of a guess.
 *
 * VO2max  : FRIEND registry percentiles, measured CPX treadmill tests,
 *           Kaminsky, Arena & Myers, Mayo Clin Proc 2015;90(11):1515-1523,
 *           Table 3 (US adults 20-79 without CVD).
 * BMI     : WHO category cut-offs; Malaysian population shares from NHMS 2023
 *           (Institute for Public Health, MOH Malaysia): overweight 32.6 %,
 *           obesity 21.8 %, i.e. 54.4 % at BMI >= 25.
 * Speed   : RunRepeat finish-time deciles, 35 M results / 28,000+ races
 *           (1st, 10th ... 90th percentile by sex, all adult ages).
 */

// FRIEND Table 3: percentiles [5, 10, 25, 50, 75, 90, 95].
const FRIEND = {
  male: {
    '20-29': [29.0, 32.1, 40.1, 48.0, 55.2, 61.8, 66.3],
    '30-39': [27.2, 30.2, 35.9, 42.4, 49.2, 56.5, 59.8],
    '40-49': [24.2, 26.8, 31.9, 37.8, 45.0, 52.1, 55.6],
    '50-59': [20.9, 22.8, 27.1, 32.6, 39.7, 45.6, 50.7],
    '60-69': [17.4, 19.8, 23.7, 28.2, 34.5, 40.3, 43.0],
    '70-79': [16.3, 17.1, 20.4, 24.4, 30.4, 36.6, 39.7],
  },
  female: {
    '20-29': [21.7, 23.9, 30.5, 37.6, 44.7, 51.3, 56.0],
    '30-39': [19.0, 20.9, 25.3, 30.2, 36.1, 41.4, 45.8],
    '40-49': [17.0, 18.8, 22.1, 26.7, 32.4, 38.4, 41.7],
    '50-59': [16.0, 17.3, 19.9, 23.4, 27.6, 32.0, 35.9],
    '60-69': [13.4, 14.6, 17.2, 20.0, 23.8, 27.0, 29.4],
    '70-79': [13.1, 13.6, 15.6, 18.3, 20.8, 23.1, 24.1],
  },
};
const FRIEND_PCT = [5, 10, 25, 50, 75, 90, 95];

// RunRepeat deciles: 1st is the fastest 1 %. Times in seconds.
const RUNREPEAT_PCT = [1, 10, 20, 30, 40, 50, 60, 70, 80, 90];
const RUNREPEAT = {
  '5k': {
    male: [1050, 1406, 1564, 1678, 1781, 1888, 2008, 2155, 2361, 2743],
    female: [1299, 1704, 1869, 1999, 2121, 2248, 2387, 2556, 2783, 3144],
  },
  '10k': {
    male: [2064, 2711, 2977, 3148, 3290, 3435, 3602, 3823, 4153, 4761],
    female: [2472, 3215, 3481, 3662, 3830, 4014, 4238, 4536, 4966, 5594],
  },
  hm: {
    male: [4717, 6035, 6553, 6903, 7096, 7188, 7798, 8191, 8757, 9768],
    female: [5755, 7021, 7558, 7945, 8290, 8643, 9044, 9545, 10231, 11301],
  },
};

// NHMS 2023 (Malaysia, adults 18+).
const NHMS23 = { overweightPct: 32.6, obesityPct: 21.8, atOrAbove25Pct: 54.4 };

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/** Linear interpolation over ascending anchors; null outside the range. */
function interp(value, xs, ys) {
  if (!Number.isFinite(value) || !xs.length) return null;
  if (value <= xs[0]) return xs[0] === value ? ys[0] : null;
  if (value >= xs[xs.length - 1]) {
    return xs[xs.length - 1] === value ? ys[ys.length - 1] : null;
  }
  for (let i = 1; i < xs.length; i++) {
    if (value <= xs[i]) {
      const t = (value - xs[i - 1]) / (xs[i] - xs[i - 1]);
      return ys[i - 1] + t * (ys[i] - ys[i - 1]);
    }
  }
  return null;
}

function ageBand(age) {
  if (age == null || !Number.isFinite(age)) return null;
  if (age < 20) return null;
  if (age < 30) return '20-29';
  if (age < 40) return '30-39';
  if (age < 50) return '40-49';
  if (age < 60) return '50-59';
  if (age < 70) return '60-69';
  if (age < 80) return '70-79';
  return null;
}

function vo2maxPercentile({ vo2max, sex, age }) {
  const band = ageBand(age);
  const table = FRIEND[sex]?.[band];
  if (!table) {
    return {
      percentile: null,
      basis: 'FRIEND 2015',
      ref: 'Kaminsky 2015, Mayo Clin Proc 90:1515',
      note: 'Needs sex and an age of 20-79',
    };
  }
  const p = interp(vo2max, table, FRIEND_PCT);
  return {
    percentile: p == null ? null : Math.round(p * 10) / 10,
    direction: 'higher_is_better',
    label: p == null ? null : 'Higher than this share of peers',
    basis: `FRIEND 2015, ${sex === 'female' ? 'women' : 'men'} ${band}`,
    ref: 'Kaminsky 2015, Mayo Clin Proc 90:1515-1523 (measured CPX, US adults)',
    note: p == null ? 'Outside the published FRIEND range' : null,
  };
}

function bmiCategory(bmi) {
  if (bmi == null) return null;
  if (bmi < 18.5) return 'underweight';
  if (bmi < 25) return 'normal';
  if (bmi < 30) return 'overweight';
  return 'obese';
}

/**
 * Malaysia: NHMS 2023 only publishes band prevalences, not a full distribution,
 * so this reports the population share your band represents - never a fake
 * percentile inside a band we have no data for.
 */
function bmiLocal(bmi) {
  const cat = bmiCategory(bmi);
  if (cat == null) return null;
  if (bmi < 25) {
    return {
      percentile: null,
      basis: 'NHMS 2023 (Malaysia)',
      ref: 'Institute for Public Health, NHMS 2023 NCD report',
      note: `BMI below 25: 45.6 % of Malaysian adults are also below 25, most in the normal 18.5-24.9 band (overweight ${NHMS23.overweightPct} %, obese ${NHMS23.obesityPct} %)`,
    };
  }
  if (bmi < 30) {
    return {
      percentile: null,
      basis: 'NHMS 2023 (Malaysia)',
      ref: 'Institute for Public Health, NHMS 2023 NCD report',
      note: `Overweight band: ${NHMS23.overweightPct} % of Malaysian adults sit here, ${NHMS23.obesityPct} % above`,
    };
  }
  return {
    percentile: null,
    basis: 'NHMS 2023 (Malaysia)',
    ref: 'Institute for Public Health, NHMS 2023 NCD report',
    note: `Obese band: ${NHMS23.obesityPct} % of Malaysian adults; ${100 - NHMS23.atOrAbove25Pct} % are below BMI 25`,
  };
}

function bmiInternational(bmi) {
  const cat = bmiCategory(bmi);
  if (cat == null) return null;
  return {
    percentile: null,
    category: cat,
    basis: 'WHO cut-offs',
    ref: 'WHO BMI classification',
    note: 'WHO defines bands, not percentiles',
  };
}

/** Percent of same-sex finishers slower than you (RunRepeat deciles). */
function speedPercentile({ seconds, distance, sex }) {
  const rows = RUNREPEAT[distance]?.[sex];
  if (!rows) {
    return {
      percentile: null,
      basis: 'RunRepeat',
      ref: 'RunRepeat finish-time deciles, 35M results',
      note: 'Needs a male/female split for 5k, 10k or hm',
    };
  }
  // RunRepeat's rank runs 1st = fastest, the opposite of FRIEND's
  // "higher = fitter". Report the share of finishers you beat so every row
  // points the same way: 100 - rank.
  const rank = interp(seconds, rows, RUNREPEAT_PCT);
  const p = rank == null ? null : 100 - rank;
  return {
    percentile: p == null ? null : Math.round(p * 10) / 10,
    direction: 'higher_is_better',
    label: p == null ? null : 'Faster than this share of finishers',
    basis: `RunRepeat, ${sex === 'female' ? 'women' : 'men'}`,
    ref: 'RunRepeat finish-time deciles (35M race results, 28,000+ races)',
    note:
      seconds < rows[0]
        ? 'Faster than the 1st-percentile anchor; no extrapolation'
        : seconds > rows[rows.length - 1]
          ? 'Slower than the 90th-percentile anchor; no extrapolation'
          : 'No Malaysian race-time distribution is published, so local is null',
  };
}

function buildReport({ profile, physiology, predictions }) {
  const sexRaw = String(profile?.sex || '').toLowerCase();
  const sex = sexRaw === 'female' ? 'female' : sexRaw === 'male' ? 'male' : null;
  const birthYear = Number(profile?.birth_year) || null;
  const age = birthYear ? new Date().getUTCFullYear() - birthYear : null;
  const heightM = Number(profile?.height_cm) > 0 ? Number(profile.height_cm) / 100 : null;
  const weightKg = Number(profile?.weight_kg) > 0 ? Number(profile.weight_kg) : null;
  const bmi = heightM && weightKg ? weightKg / (heightM * heightM) : null;

  const vo2 = Number(physiology?.vo2Max) || null;
  const out = {
    demographics: {
      age,
      sex,
      height_cm: profile?.height_cm ?? null,
      weight_kg: weightKg,
      bmi: bmi == null ? null : Math.round(bmi * 10) / 10,
      bmi_category: bmiCategory(bmi),
    },
    metrics: {},
  };

  if (vo2 != null) {
    out.metrics.vo2max = {
      value: vo2,
      unit: 'ml/kg/min',
      model:
        physiology?.vo2MaxSource === 'vdot'
          ? 'VDOT (Daniels), calibrated from your runs - not CPX'
          : 'Uth-Sørensen (HRmax/HRrest) - model estimate, not CPX',
      international: vo2maxPercentile({ vo2max: vo2, sex, age }),
      local: {
        percentile: null,
        basis: 'Malaysia',
        ref: null,
        note: 'No national VO2max reference distribution is published',
      },
    };
  }
  if (bmi != null) {
    out.metrics.bmi = {
      value: Math.round(bmi * 10) / 10,
      unit: 'kg/m2',
      model: 'weight / height^2 from your profile',
      international: bmiInternational(bmi),
      local: bmiLocal(bmi),
    };
  }

  const speedSets = [
    ['5k', predictions?.pace5kSec],
    ['10k', predictions?.t10kSec],
    ['hm', predictions?.tHalfSec],
  ];
  for (const [distance, seconds] of speedSets) {
    if (!seconds) continue;
    out.metrics[`speed_${distance}`] = {
      value: Math.round(seconds),
      unit: 's',
      model: 'Daniels VDOT prediction from current fitness - not a race result',
      international: speedPercentile({ seconds, distance, sex }),
      local: {
        percentile: null,
        basis: 'Malaysia',
        ref: null,
        note: 'No Malaysian finish-time distribution is published',
      },
    };
  }
  return out;
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const _reportCache = new Map(); // device -> { at, value }

/**
 * 5-minute per-device memo. The report reads the whole PMC + analytics, the
 * slowest endpoint the app calls; reopening Data must not pay for it twice.
 * Only successful reports are cached.
 */
function cachedReport(device, build) {
  const hit = _reportCache.get(device);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return Promise.resolve(hit.value);
  const out = Promise.resolve().then(build);
  out.then(
    (value) => _reportCache.set(device, { at: Date.now(), value }),
    () => {},
  );
  return out;
}

/** A workout/sync write changes the inputs, so drop the memo. */
function invalidateReportCache(device) {
  if (device) _reportCache.delete(device);
  else _reportCache.clear();
}

module.exports = {
  buildReport,
  vo2maxPercentile,
  speedPercentile,
  bmiLocal,
  cachedReport,
  invalidateReportCache,
};
