/**
 * Training load, estimated. Garmin's Training Status and load focus are not in the Personal API,
 * so this is Banister's TRIMP from each activity's duration and average heart rate.
 */
import { round } from "./stats.js";

export type Sex = "male" | "female";

/** Banister's exponential weighting constants. */
const BANISTER = {
  male: { a: 0.64, b: 1.92 },
  female: { a: 0.86, b: 1.67 },
} as const;

export const LOAD_RULES = {
  ACUTE_DAYS: 7,
  CHRONIC_DAYS: 28,
  /** Acute:chronic ratio bands. Rules of thumb from the sports-science literature, not thresholds. */
  RATIO_LOW: 0.8,
  RATIO_HIGH: 1.3,
  RATIO_VERY_HIGH: 1.5,
} as const;

/**
 * TRIMP = minutes x HRr x a x e^(b x HRr), where HRr is the fraction of heart rate reserve used.
 * Null when the inputs cannot give a meaningful number.
 */
export function banisterTrimp(
  durationMin: number | null,
  avgHr: number | null,
  restHr: number | null,
  maxHr: number | null,
  sex: Sex = "male",
): number | null {
  if (durationMin === null || avgHr === null || restHr === null || maxHr === null) return null;
  if (durationMin <= 0 || maxHr <= restHr) return null;
  const reserve = Math.min(1, Math.max(0, (avgHr - restHr) / (maxHr - restHr)));
  const { a, b } = BANISTER[sex];
  return round(durationMin * reserve * a * Math.exp(b * reserve), 1);
}

export type LoadBand = "low" | "steady" | "high" | "very_high" | "unknown";

export interface LoadRatio {
  acute_daily_avg: number | null;
  chronic_daily_avg: number | null;
  ratio: number | null;
  band: LoadBand;
}

/** `dailyLoad` is oldest first and must cover at least the chronic window, ending on the as-of day. */
export function acuteChronicRatio(dailyLoad: readonly number[]): LoadRatio {
  const avg = (days: number) => dailyLoad.slice(-days).reduce((a, b) => a + b, 0) / days;
  const acute = avg(LOAD_RULES.ACUTE_DAYS);
  const chronic = avg(LOAD_RULES.CHRONIC_DAYS);
  const enough = dailyLoad.length >= LOAD_RULES.CHRONIC_DAYS && chronic > 0;
  const ratio = enough ? round(acute / chronic, 2) : null;
  let band: LoadBand = "unknown";
  if (ratio !== null) {
    band =
      ratio < LOAD_RULES.RATIO_LOW
        ? "low"
        : ratio <= LOAD_RULES.RATIO_HIGH
          ? "steady"
          : ratio <= LOAD_RULES.RATIO_VERY_HIGH
            ? "high"
            : "very_high";
  }
  return { acute_daily_avg: round(acute, 1), chronic_daily_avg: round(chronic, 1), ratio, band };
}
