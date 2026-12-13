/**
 * The readiness verdict. Garmin's own Training Readiness is not in the Personal API, so this is
 * our estimate, from four things the API does give: overnight HRV, resting heart rate, sleep
 * duration and sleep score, each read against the owner's own recent baseline.
 */
import { round, zScore, type Summary } from "./stats.js";

export const READINESS_RULES = {
  /** Days of history the baseline is computed over (today excluded). */
  BASELINE_DAYS: 60,
  /** Below this many valid days a metric's baseline is not trusted. */
  MIN_BASELINE_DAYS: 21,
  HRV_Z_AMBER: -1,
  HRV_Z_RED: -1.5,
  RHR_ABOVE_MEAN_AMBER_BPM: 5,
  RHR_ABOVE_MEAN_RED_BPM: 8,
  SLEEP_MIN_AMBER: 6 * 60,
  SLEEP_SCORE_AMBER: 60,
  /** This many amber signals together make the verdict red. */
  AMBERS_FOR_RED: 2,
} as const;

export type Flag = "ok" | "watch" | "alert" | "unknown";
export type Verdict = "green" | "amber" | "red" | "unknown";

export interface MetricReading {
  value: number | null;
  baseline_mean: number | null;
  baseline_sd: number | null;
  /** Valid days the baseline was computed from. */
  baseline_days: number;
  z_score: number | null;
  delta_pct: number | null;
  flag: Flag;
}

function trusted(baseline: Summary | null): Summary | null {
  return baseline !== null && baseline.n >= READINESS_RULES.MIN_BASELINE_DAYS ? baseline : null;
}

/** Figures for display. Thresholds are applied to the unrounded values, in `assessReadiness`. */
export function reading(value: number | null, baseline: Summary | null): Omit<MetricReading, "flag"> {
  const base = trusted(baseline);
  const z = value !== null && base ? zScore(value, base) : null;
  return {
    value,
    baseline_mean: base ? round(base.mean, 1) : null,
    baseline_sd: base ? round(base.sd, 1) : null,
    baseline_days: baseline?.n ?? 0,
    z_score: z === null ? null : round(z, 2),
    delta_pct: value !== null && base && base.mean !== 0 ? round(((value - base.mean) / base.mean) * 100, 1) : null,
  };
}

export interface ReadinessInput {
  hrv_ms: number | null;
  rhr_bpm: number | null;
  sleep_min: number | null;
  sleep_score: number | null;
  baselines: {
    hrv_ms: Summary | null;
    rhr_bpm: Summary | null;
    sleep_min: Summary | null;
    sleep_score: Summary | null;
  };
}

export interface ReadinessResult {
  verdict: Verdict;
  /** Up to four plain sentences: what drove the verdict, or why there is none. */
  reasons: string[];
  /** `complete`: all four inputs present. `partial`: some missing. `missing`: no overnight data at all. */
  data_status: "complete" | "partial" | "missing";
  baseline_status: "ready" | "building";
  metrics: {
    hrv_ms: MetricReading;
    rhr_bpm: MetricReading;
    sleep_min: MetricReading;
    sleep_score: MetricReading;
  };
}

/** Whole minutes as `6 h 05 min`. Rounds first, so 419.5 is `7 h 00 min`, never `6 h 60 min`. */
export function hoursAndMinutes(minutes: number): string {
  const whole = Math.round(minutes);
  return `${Math.floor(whole / 60)} h ${String(whole % 60).padStart(2, "0")} min`;
}

const list = (items: string[]) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function assessReadiness(input: ReadinessInput): ReadinessResult {
  const R = READINESS_RULES;
  const ambers: string[] = [];
  const reds: string[] = [];
  const notes: string[] = [];
  /** Signals that were actually compared with a threshold and passed. */
  const fine: string[] = [];

  // HRV: judged against its own spread.
  const hrv = reading(input.hrv_ms, input.baselines.hrv_ms);
  const hrvBase = trusted(input.baselines.hrv_ms);
  const hrvZ = input.hrv_ms !== null && hrvBase ? zScore(input.hrv_ms, hrvBase) : null;
  let hrvFlag: Flag = "unknown";
  if (hrvZ !== null) {
    if (hrvZ < R.HRV_Z_RED) {
      hrvFlag = "alert";
      reds.push(`Overnight HRV ${hrv.value} ms is well below your ${hrv.baseline_mean} ms baseline (z ${hrv.z_score}).`);
    } else if (hrvZ < R.HRV_Z_AMBER) {
      hrvFlag = "watch";
      ambers.push(`Overnight HRV ${hrv.value} ms is below your ${hrv.baseline_mean} ms baseline (z ${hrv.z_score}).`);
    } else {
      hrvFlag = "ok";
      fine.push("HRV");
    }
  }

  // Resting heart rate: judged in beats above the mean.
  const rhr = reading(input.rhr_bpm, input.baselines.rhr_bpm);
  const rhrBase = trusted(input.baselines.rhr_bpm);
  let rhrFlag: Flag = "unknown";
  if (input.rhr_bpm !== null && rhrBase) {
    const above = input.rhr_bpm - rhrBase.mean;
    if (above > R.RHR_ABOVE_MEAN_RED_BPM) {
      rhrFlag = "alert";
      reds.push(`Resting HR ${rhr.value} bpm is ${round(above, 1)} bpm above your ${rhr.baseline_mean} bpm baseline.`);
    } else if (above > R.RHR_ABOVE_MEAN_AMBER_BPM) {
      rhrFlag = "watch";
      ambers.push(`Resting HR ${rhr.value} bpm is ${round(above, 1)} bpm above your ${rhr.baseline_mean} bpm baseline.`);
    } else {
      rhrFlag = "ok";
      fine.push("resting heart rate");
    }
  }

  // Sleep: absolute thresholds, so they work before a baseline exists. Short sleep and a low
  // score are one signal, not two.
  const sleepMin = reading(input.sleep_min, input.baselines.sleep_min);
  const sleepScore = reading(input.sleep_score, input.baselines.sleep_score);
  const shortSleep = sleepMin.value !== null && sleepMin.value < R.SLEEP_MIN_AMBER;
  const lowScore = sleepScore.value !== null && sleepScore.value < R.SLEEP_SCORE_AMBER;
  if (shortSleep || lowScore) {
    const parts: string[] = [];
    if (shortSleep) parts.push(`only ${hoursAndMinutes(sleepMin.value!)} of sleep`);
    if (lowScore) parts.push(`sleep score ${sleepScore.value}`);
    ambers.push(`Poor night: ${parts.join(", ")}.`);
  } else if (sleepMin.value !== null || sleepScore.value !== null) {
    fine.push("sleep");
  }
  const sleepMinFlag: Flag = sleepMin.value === null ? "unknown" : shortSleep ? "watch" : "ok";
  const sleepScoreFlag: Flag = sleepScore.value === null ? "unknown" : lowScore ? "watch" : "ok";

  const present = [input.hrv_ms, input.rhr_bpm, input.sleep_min, input.sleep_score].filter((v) => v !== null).length;
  const overnight = [input.hrv_ms, input.sleep_min, input.sleep_score].filter((v) => v !== null).length;
  const data_status = overnight === 0 ? "missing" : present === 4 ? "complete" : "partial";

  // Name only what is really held back by a short baseline.
  const waiting = [
    hrvBase ? null : `HRV (${input.baselines.hrv_ms?.n ?? 0} days)`,
    rhrBase ? null : `resting HR (${input.baselines.rhr_bpm?.n ?? 0} days)`,
  ].filter((v): v is string => v !== null);
  const building = waiting.length > 0;
  if (building) {
    notes.push(`Baseline still building for ${list(waiting)}; ${R.MIN_BASELINE_DAYS} valid days are needed before it is judged.`);
  }

  const metrics = {
    hrv_ms: { ...hrv, flag: hrvFlag },
    rhr_bpm: { ...rhr, flag: rhrFlag },
    sleep_min: { ...sleepMin, flag: sleepMinFlag },
    sleep_score: { ...sleepScore, flag: sleepScoreFlag },
  };
  const baseline_status = building ? "building" : "ready";

  // No overnight data means no verdict. A green light on an unsynced watch would be a lie.
  if (data_status === "missing") {
    return {
      verdict: "unknown",
      reasons: ["No sleep or HRV data for this night yet. Sync the watch with Garmin Connect and ask again."],
      data_status,
      baseline_status,
      metrics,
    };
  }

  if (data_status === "partial") {
    const missing = [
      input.hrv_ms === null ? "HRV" : null,
      input.rhr_bpm === null ? "resting HR" : null,
      input.sleep_min === null ? "sleep duration" : null,
      input.sleep_score === null ? "sleep score" : null,
    ].filter((v): v is string => v !== null);
    notes.push(`Missing for this night: ${list(missing)}.`);
  }

  let verdict: Verdict;
  let reasons: string[];
  if (reds.length > 0 || ambers.length >= R.AMBERS_FOR_RED) {
    verdict = "red";
    reasons = [...reds, ...ambers];
  } else if (ambers.length === 1) {
    verdict = "amber";
    reasons = [...ambers];
  } else if (fine.length > 0) {
    verdict = "green";
    reasons = [`${capitalize(list(fine))} ${fine.length === 1 ? "is" : "are"} within range.`];
  } else {
    // Data arrived, but nothing could be compared with a threshold: that is not a green light.
    verdict = "unknown";
    reasons = ["Nothing could be judged for this night yet."];
  }
  return { verdict, reasons: [...reasons, ...notes].slice(0, 4), data_status, baseline_status, metrics };
}
