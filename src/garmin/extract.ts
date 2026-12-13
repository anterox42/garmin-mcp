/**
 * Turning Garmin's payloads into our own small, stable records.
 *
 * Garmin documents the Personal API's paths but not its response bodies, and the bodies are the
 * ones behind the Garmin Connect web app: they nest differently per service and change without
 * notice. So nothing here assumes a fixed shape. Each metric lists the field names it is known
 * (or likely) to appear under, and is looked up by name wherever it sits in the record. A field
 * that is missing becomes `null`, never an exception, and `health_check` reports which metrics
 * resolved so that drift is visible instead of silent.
 */
import { isIsoDate, type IsoDate } from "../core/dates.js";
import { isNum } from "../core/stats.js";

type Obj = Record<string, unknown>;

export function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const MAX_DEPTH = 4;

/** Breadth-first search for a key (case-insensitive) in nested objects. Arrays are not entered. */
function findKey(root: unknown, name: string): unknown {
  const wanted = name.toLowerCase();
  let level: unknown[] = [root];
  for (let depth = 0; depth <= MAX_DEPTH && level.length > 0; depth++) {
    const next: unknown[] = [];
    for (const node of level) {
      if (!isObj(node)) continue;
      for (const [k, v] of Object.entries(node)) {
        if (k.toLowerCase() === wanted && v !== null && v !== undefined) return v;
        if (isObj(v)) next.push(v);
      }
    }
    level = next;
  }
  return undefined;
}

function directKey(node: Obj, name: string): unknown {
  const wanted = name.toLowerCase();
  for (const [k, v] of Object.entries(node)) if (k.toLowerCase() === wanted) return v;
  return undefined;
}

/**
 * Look a value up by candidate names, in order of preference. A candidate may be a dotted path
 * (`sleepScores.overall.value`): its first segment is searched for anywhere, the rest directly.
 */
export function pick(root: unknown, candidates: readonly string[]): unknown {
  for (const candidate of candidates) {
    const [head, ...rest] = candidate.split(".") as [string, ...string[]];
    let value = findKey(root, head);
    for (const segment of rest) {
      value = isObj(value) ? directKey(value, segment) : undefined;
      if (value === undefined) break;
    }
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

export function pickNumber(root: unknown, candidates: readonly string[]): number | null {
  const value = pick(root, candidates);
  if (isNum(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}

/** Like `pickNumber`, but Garmin's negative "no data" sentinels (-1, -2) become null. */
export function pickNonNegative(root: unknown, candidates: readonly string[]): number | null {
  const value = pickNumber(root, candidates);
  return value !== null && value >= 0 ? value : null;
}

/** For values where zero means "not measured" (a heart rate). */
export function pickPositive(root: unknown, candidates: readonly string[]): number | null {
  const value = pickNumber(root, candidates);
  return value !== null && value > 0 ? value : null;
}

export function pickString(root: unknown, candidates: readonly string[]): string | null {
  const value = pick(root, candidates);
  return typeof value === "string" && value !== "" ? value : null;
}

const DATE_KEYS = ["calendarDate", "date", "summaryDate", "day"] as const;

export function recordDate(record: unknown): IsoDate | null {
  if (!isObj(record)) return null;
  for (const key of DATE_KEYS) {
    const value = record[key];
    if (typeof value === "string" && isIsoDate(value.slice(0, 10))) return value.slice(0, 10);
  }
  return null;
}

/**
 * Find the list of per-day records in a payload, wherever it is: the payload itself, or an array
 * under any key up to two levels down (`{ data: [...] }`, `{ hrvSummaries: [...] }`).
 */
export function dayRecords(payload: unknown): Array<{ date: IsoDate; record: Obj }> {
  const collect = (list: unknown[]) => {
    const out: Array<{ date: IsoDate; record: Obj }> = [];
    for (const item of list) {
      const date = recordDate(item);
      if (date && isObj(item)) out.push({ date, record: item });
    }
    return out;
  };

  let level: unknown[] = [payload];
  for (let depth = 0; depth <= 2; depth++) {
    const next: unknown[] = [];
    for (const node of level) {
      if (Array.isArray(node)) {
        const found = collect(node);
        if (found.length > 0) return found;
      } else if (isObj(node)) {
        next.push(...Object.values(node));
      }
    }
    level = next;
  }
  // A single-day payload that is itself the record.
  const date = recordDate(payload);
  return date && isObj(payload) ? [{ date, record: payload }] : [];
}

/** Find the first array of objects in a payload (the payload itself, or one level down). */
export function objectList(payload: unknown): Obj[] {
  if (Array.isArray(payload)) return payload.filter(isObj);
  if (isObj(payload)) {
    for (const value of Object.values(payload)) {
      if (Array.isArray(value) && value.some(isObj)) return value.filter(isObj);
    }
  }
  return [];
}

const secondsToMinutes = (seconds: number | null) => (seconds === null ? null : Math.round(seconds / 60));

function epochToIso(value: unknown): string | null {
  if (!isNum(value) || value <= 0) return null;
  const ms = value < 1e11 ? value * 1000 : value;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// ---------------------------------------------------------------------------------------------
// Daily summary

export interface DailySummaryDay {
  rhr_bpm: number | null;
  stress_avg: number | null;
  steps: number | null;
  body_battery_high: number | null;
  body_battery_low: number | null;
  body_battery_at_wake: number | null;
}

/** A Body Battery level is 0 to 100; anything else under that name is not one. */
const level = (value: number | null) => (value !== null && value <= 100 ? value : null);

export function extractDailySummary(record: unknown): DailySummaryDay {
  return {
    // First in each list: the v2 daily summary as observed in December 2026 (nested groups).
    // The rest: the flat names the Garmin Connect web app's older summary uses.
    rhr_bpm: pickPositive(record, ["heartRate.restingValue", "restingHeartRate", "restingHeartRateInBeatsPerMinute", "restingHr", "rhr"]),
    stress_avg: pickNonNegative(record, ["stress.avgLevel", "averageStressLevel", "avgStressLevel", "overallStressLevel", "averageStress"]),
    steps: pickNonNegative(record, ["movement.steps.value", "totalSteps", "steps"]),
    body_battery_high: level(pickNonNegative(record, ["bodyBattery.maxValue", "bodyBatteryHighestValue", "bodyBatteryHigh"])),
    body_battery_low: level(pickNonNegative(record, ["bodyBattery.minValue", "bodyBatteryLowestValue", "bodyBatteryLow"])),
    // The v2 summary has no at-wake value; the Body Battery report's morning peak stands in.
    body_battery_at_wake: level(pickNonNegative(record, ["bodyBatteryAtWakeTime", "bodyBatteryAtWake"])),
  };
}

// ---------------------------------------------------------------------------------------------
// HRV

export interface HrvDay {
  hrv_ms: number | null;
  hrv_weekly_avg_ms: number | null;
  hrv_5min_high_ms: number | null;
  /** Garmin's own classification, e.g. BALANCED, UNBALANCED, LOW, POOR. */
  hrv_status: string | null;
  hrv_baseline_low_ms: number | null;
  hrv_baseline_high_ms: number | null;
}

export function extractHrv(record: unknown): HrvDay {
  return {
    hrv_ms: pickNonNegative(record, ["lastNightAvg", "avgOvernightHrv", "lastNightAverage"]),
    hrv_weekly_avg_ms: pickNonNegative(record, ["weeklyAvg", "weeklyAverage"]),
    hrv_5min_high_ms: pickNonNegative(record, ["lastNight5MinHigh"]),
    hrv_status: pickString(record, ["status", "hrvStatus"]),
    hrv_baseline_low_ms: pickNonNegative(record, ["baseline.balancedLow", "balancedLow"]),
    hrv_baseline_high_ms: pickNonNegative(record, ["baseline.balancedUpper", "balancedUpper"]),
  };
}

// ---------------------------------------------------------------------------------------------
// Sleep

export interface SleepDay {
  sleep_min: number | null;
  sleep_score: number | null;
  deep_min: number | null;
  light_min: number | null;
  rem_min: number | null;
  awake_min: number | null;
  /** ISO instants (UTC). */
  sleep_start: string | null;
  sleep_end: string | null;
  /** Resting heart rate as the sleep service reports it; a fallback for the daily summary's. */
  sleep_rhr_bpm: number | null;
  /** Overnight HRV as the sleep service reports it; a fallback for the HRV service's. */
  sleep_hrv_ms: number | null;
}

export function extractSleep(record: unknown): SleepDay {
  const seconds = (names: string[]) => secondsToMinutes(pickNonNegative(record, names));
  return {
    sleep_min: seconds(["sleepTimeSeconds", "totalSleepSeconds", "sleepTimeInSeconds", "sleepDurationInSeconds"]),
    sleep_score: pickNonNegative(record, [
      "sleepScores.overall.value",
      "overallSleepScore.value",
      "sleepScore",
      "overallSleepScore",
      "overallScore",
    ]),
    deep_min: seconds(["deepSleepSeconds", "deepSleepDurationInSeconds"]),
    light_min: seconds(["lightSleepSeconds", "lightSleepDurationInSeconds"]),
    rem_min: seconds(["remSleepSeconds", "remSleepInSeconds"]),
    awake_min: seconds(["awakeSleepSeconds", "awakeDurationInSeconds"]),
    sleep_start: epochToIso(pick(record, ["sleepStartTimestampGMT", "sleepStartTimestamp"])),
    sleep_end: epochToIso(pick(record, ["sleepEndTimestampGMT", "sleepEndTimestamp"])),
    sleep_rhr_bpm: pickPositive(record, ["restingHeartRate"]),
    sleep_hrv_ms: pickNonNegative(record, ["avgOvernightHrv"]),
  };
}

// ---------------------------------------------------------------------------------------------
// Body Battery

export interface BodyBatteryDay {
  body_battery_high: number | null;
  body_battery_low: number | null;
  body_battery_charged: number | null;
  body_battery_drained: number | null;
  /** Highest level between 03:00 and 12:00 local time: a stand-in for "at wake" when Garmin gives none. */
  body_battery_morning_peak: number | null;
}

/**
 * Where the timestamp and the level sit in each sample tuple. Garmin describes the columns in
 * `bodyBatteryValueDescriptorDTOList`; without it, the two shapes seen so far are
 * `[timestampMs, level]` and `[timestampMs, "MEASURED", level, version]`.
 */
function sampleColumns(record: unknown, first: unknown[]): { time: number; level: number } {
  const descriptors = pick(record, ["bodyBatteryValueDescriptorDTOList"]);
  if (Array.isArray(descriptors)) {
    const indexOf = (pattern: RegExp) => {
      const hit = descriptors.find((d) => isObj(d) && pattern.test(String(d.bodyBatteryValueDescriptorKey ?? "")));
      const index = isObj(hit) ? hit.bodyBatteryValueDescriptorIndex : undefined;
      return isNum(index) && Number.isInteger(index) && index >= 0 ? index : null;
    };
    const time = indexOf(/timestamp/i);
    const level = indexOf(/level/i);
    if (time !== null && level !== null && time !== level) return { time, level };
  }
  return { time: 0, level: first.length <= 2 || isNum(first[1]) ? 1 : 2 };
}

function bodyBatterySamples(record: unknown): Array<{ ms: number; level: number }> {
  const series = pick(record, ["bodyBatteryValuesArray", "bodyBatteryValues"]);
  if (!Array.isArray(series)) return [];
  const first = series.find(Array.isArray) as unknown[] | undefined;
  if (!first) return [];
  const columns = sampleColumns(record, first);
  const out: Array<{ ms: number; level: number }> = [];
  for (const sample of series) {
    if (!Array.isArray(sample)) continue;
    const ms = sample[columns.time];
    const level = sample[columns.level];
    if (isNum(ms) && ms > 1e11 && isNum(level) && level >= 0 && level <= 100) out.push({ ms, level });
  }
  return out;
}

// Building an Intl formatter is far more expensive than using one, and a Worker on the free plan
// has about 10 ms of CPU per request: keep one per time zone.
const hourFormatters = new Map<string, Intl.DateTimeFormat>();

function localHour(ms: number, timeZone: string): number {
  let formatter = hourFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" });
    hourFormatters.set(timeZone, formatter);
  }
  return Number(formatter.format(ms));
}

export function extractBodyBattery(record: unknown, timeZone: string): BodyBatteryDay {
  const samples = bodyBatterySamples(record);
  const levels = samples.map((s) => s.level);
  const morning = samples.filter((s) => {
    const hour = localHour(s.ms, timeZone);
    return hour >= 3 && hour < 12;
  });
  return {
    body_battery_high: levels.length ? Math.max(...levels) : null,
    body_battery_low: levels.length ? Math.min(...levels) : null,
    body_battery_charged: pickNonNegative(record, ["charged"]),
    body_battery_drained: pickNonNegative(record, ["drained"]),
    body_battery_morning_peak: morning.length ? Math.max(...morning.map((s) => s.level)) : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Stress (fallback when the daily summary has none)

export function extractStress(record: unknown): number | null {
  return pickNonNegative(record, ["overallStressLevel", "averageStressLevel", "avgStressLevel"]);
}

// ---------------------------------------------------------------------------------------------
// Activities

export interface Activity {
  activity_id: number | string;
  name: string | null;
  type: string | null;
  /** Local wall-clock start, `YYYY-MM-DD HH:mm:ss`. */
  start_local: string | null;
  date: IsoDate | null;
  duration_min: number | null;
  distance_km: number | null;
  avg_hr_bpm: number | null;
  max_hr_bpm: number | null;
  aerobic_training_effect: number | null;
  anaerobic_training_effect: number | null;
  /** Garmin's own load figure for the activity (EPOC based), when present. */
  garmin_training_load: number | null;
  calories_kcal: number | null;
  elevation_gain_m: number | null;
}

const round1 = (value: number | null) => (value === null ? null : Math.round(value * 10) / 10);

export function extractActivity(record: unknown): Activity | null {
  if (!isObj(record)) return null;
  const id = record.activityId;
  if (!isNum(id) && typeof id !== "string") return null;
  const start = pickString(record, ["startTimeLocal"]);
  const date = start && isIsoDate(start.slice(0, 10)) ? start.slice(0, 10) : null;
  const seconds = pickNonNegative(record, ["duration", "movingDuration", "elapsedDuration"]);
  const meters = pickNonNegative(record, ["distance"]);
  return {
    activity_id: id,
    name: pickString(record, ["activityName"]),
    type: pickString(record, ["activityType.typeKey", "activityTypeDTO.typeKey", "typeKey"]),
    start_local: start,
    date,
    duration_min: seconds === null ? null : round1(seconds / 60),
    distance_km: meters === null ? null : Math.round(meters / 10) / 100,
    avg_hr_bpm: pickPositive(record, ["averageHR", "avgHr", "averageHeartRate"]),
    max_hr_bpm: pickPositive(record, ["maxHR", "maxHr", "maxHeartRate"]),
    aerobic_training_effect: round1(pickNonNegative(record, ["aerobicTrainingEffect", "trainingEffect"])),
    anaerobic_training_effect: round1(pickNonNegative(record, ["anaerobicTrainingEffect"])),
    garmin_training_load: round1(pickNonNegative(record, ["activityTrainingLoad"])),
    calories_kcal: pickNonNegative(record, ["calories"]),
    elevation_gain_m: round1(pickNonNegative(record, ["elevationGain"])),
  };
}

// ---------------------------------------------------------------------------------------------
// Heart rate zones

export interface HeartRateProfile {
  max_hr_bpm: number | null;
  lactate_threshold_hr_bpm: number | null;
}

export function extractHeartRateProfile(payload: unknown): HeartRateProfile {
  const zones = objectList(payload);
  const preferred = zones.find((z) => String(z.sport ?? "").toUpperCase() === "DEFAULT") ?? zones[0] ?? payload;
  return {
    max_hr_bpm: pickPositive(preferred, ["maxHeartRateUsed", "maxHeartRate"]),
    lactate_threshold_hr_bpm: pickPositive(preferred, ["lactateThresholdHeartRateUsed", "lactateThresholdHeartRate"]),
  };
}
