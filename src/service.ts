/**
 * What the MCP tools do, with no knowledge of MCP, HTTP or Cloudflare.
 * Every method returns a plain JSON-ready object.
 */
import { addDays, diffDays, eachDay, isIsoDate, todayInZone, type IsoDate } from "./core/dates.js";
import { acuteChronicRatio, banisterTrimp, LOAD_RULES, type Sex } from "./core/load.js";
import { assessReadiness, hoursAndMinutes, reading, READINESS_RULES, type Flag, type MetricReading } from "./core/readiness.js";
import { GarminError } from "./garmin/errors.js";
import { round, roundOrNull, summarize, type Summary } from "./core/stats.js";
import type { GarminClient } from "./garmin/client.js";
import {
  loadActivities,
  loadActivityRaw,
  loadBodyBattery,
  loadDailySummaries,
  loadHeartRateProfile,
  loadHrv,
  loadSleep,
  loadSleepDetail,
  loadStress,
  type ActivityPage,
  type DataContext,
} from "./garmin/data.js";
import type { Activity, SleepDay } from "./garmin/extract.js";
import type { TokenProvider } from "./garmin/token.js";
import type { Cache } from "./platform/store.js";

export const SERVER_VERSION = "0.1.0";

export const LIMITS = {
  DAILY_METRICS_MAX_DAYS: 90,
  SLEEP_MAX_DAYS: 90,
  HRV_MAX_DAYS: 180,
  ACTIVITIES_MAX_DAYS: 366,
  ACTIVITIES_MAX: 200,
  SLEEP_TREND_MAX_DAYS: 60,
  LOAD_MAX_DAYS: 90,
  /** Use the 7-day stress endpoint only for ranges this short: it costs a call per week. */
  STRESS_FALLBACK_MAX_DAYS: 14,
  KEY_EXPIRY_WARNING_DAYS: 14,
} as const;

/** A request the caller got wrong. The message is shown to the model as the tool error. */
export class InputError extends Error {
  override readonly name = "InputError";
}

export interface DayMetrics {
  date: IsoDate;
  rhr_bpm: number | null;
  hrv_ms: number | null;
  hrv_weekly_avg_ms: number | null;
  hrv_status: string | null;
  hrv_baseline_low_ms: number | null;
  hrv_baseline_high_ms: number | null;
  sleep_min: number | null;
  sleep_score: number | null;
  deep_min: number | null;
  light_min: number | null;
  rem_min: number | null;
  awake_min: number | null;
  sleep_start: string | null;
  sleep_end: string | null;
  body_battery_wake: number | null;
  /** True when Garmin gave no at-wake value and the morning peak stands in for it. */
  body_battery_wake_estimated: boolean;
  body_battery_high: number | null;
  body_battery_low: number | null;
  stress_avg: number | null;
  steps: number | null;
}

export interface ServiceOptions {
  client: GarminClient;
  tokens: TokenProvider;
  cache: Cache;
  timeZone: string;
  /** For the TRIMP estimate. */
  sex?: Sex;
  /** `YYYY-MM-DD` the Garmin key expires, if the owner recorded it. */
  keyExpires?: string;
  now?: () => Date;
}

const BASELINE_METRICS = ["hrv_ms", "rhr_bpm", "sleep_min", "sleep_score", "body_battery_wake", "stress_avg"] as const;
type BaselineMetric = (typeof BASELINE_METRICS)[number];
type Baselines = Record<BaselineMetric, Summary | null>;

const hm = (minutes: number | null) => (minutes === null ? "n/a" : hoursAndMinutes(minutes));

function publicSummary(summary: Summary | null) {
  return summary ? { mean: round(summary.mean, 1), sd: round(summary.sd, 1), days: summary.n } : null;
}

export class HealthService {
  private readonly ctx: DataContext;
  private readonly tokens: TokenProvider;
  private readonly cacheStats: Cache["stats"];
  private readonly sex: Sex;
  private readonly keyExpires: IsoDate | null;
  private readonly now: () => Date;
  private readonly skipped: string[] = [];

  constructor(options: ServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.ctx = {
      client: options.client,
      cache: options.cache,
      timeZone: options.timeZone,
      today: todayInZone(options.timeZone, this.now()),
    };
    this.tokens = options.tokens;
    this.cacheStats = options.cache.stats;
    this.sex = options.sex ?? "male";
    this.keyExpires = isIsoDate(options.keyExpires) ? options.keyExpires : null;
  }

  get today(): IsoDate {
    return this.ctx.today;
  }

  // -------------------------------------------------------------------------------------------
  // Input handling

  private date(value: string | undefined, name: string): IsoDate {
    if (value === undefined) return this.today;
    if (!isIsoDate(value)) throw new InputError(`${name} must be a real date as YYYY-MM-DD.`);
    if (value > this.today) throw new InputError(`${name} is in the future. Today is ${this.today} (${this.ctx.timeZone}).`);
    return value;
  }

  private range(start: string, end: string, maxDays: number): { start: IsoDate; end: IsoDate } {
    if (!isIsoDate(start) || !isIsoDate(end)) throw new InputError("start_date and end_date must be real dates as YYYY-MM-DD.");
    if (end < start) throw new InputError("end_date is before start_date.");
    if (start > this.today) throw new InputError(`start_date is in the future. Today is ${this.today} (${this.ctx.timeZone}).`);
    const clampedEnd = end > this.today ? this.today : end;
    const days = diffDays(start, clampedEnd) + 1;
    if (days > maxDays) throw new InputError(`That is ${days} days; this tool returns at most ${maxDays} per call. Split the range.`);
    return { start, end: clampedEnd };
  }

  private warnings(): string[] {
    const out = [...this.skipped];
    if (!this.keyExpires) return out;
    const left = diffDays(this.today, this.keyExpires);
    if (left < 0) out.push(`The Garmin API key was due to expire on ${this.keyExpires}. Create a new one and update GARMIN_API_KEY.`);
    else if (left <= LIMITS.KEY_EXPIRY_WARNING_DAYS) {
      out.push(`The Garmin API key expires in ${left} day(s), on ${this.keyExpires}. Create a new one and update GARMIN_API_KEY.`);
    }
    return out;
  }

  /** An extra that could not be read: say so in `warnings` instead of failing the answer. */
  private skip<T>(what: string, load: Promise<T>): Promise<T | undefined> {
    return load.catch((error: unknown) => {
      if (!(error instanceof GarminError)) throw error;
      const note = `${what} could not be read and is left out: ${error.message}`;
      if (!this.skipped.includes(note)) this.skipped.push(note);
      return undefined;
    });
  }

  // -------------------------------------------------------------------------------------------
  // Per-day data

  /**
   * One merged record per calendar day in the range, including days with no data.
   *
   * Body Battery and stress are extras: they never feed the verdict, so they are read last and,
   * unless `strict`, a failure costs those fields (and adds a warning) rather than the answer.
   * `beforeExtras` runs between the two stages, for calls that matter more than the extras.
   */
  async days(start: IsoDate, end: IsoDate, options: { strict?: boolean; beforeExtras?: () => Promise<void> } = {}): Promise<DayMetrics[]> {
    const [summaries, hrv, sleep] = await Promise.all([
      loadDailySummaries(this.ctx, start, end),
      loadHrv(this.ctx, start, end),
      loadSleep(this.ctx, start, end),
    ]);
    await options.beforeExtras?.();
    const extra = <T>(what: string, load: Promise<T>) => (options.strict ? load : this.skip(what, load));

    // The daily summary carries stress and the day's Body Battery range, but no level at wake:
    // that comes from the Body Battery report. The stress endpoint (a call per week) is used
    // only when the summary has no stress at all.
    const summaryValues = [...summaries.values()];
    const needBodyBattery =
      summaryValues.length === 0 || summaryValues.some((s) => s.body_battery_at_wake === null || s.body_battery_high === null);
    const needStress =
      !summaryValues.some((s) => s.stress_avg !== null) && diffDays(start, end) < LIMITS.STRESS_FALLBACK_MAX_DAYS;
    const [bodyBattery, stress] = await Promise.all([
      needBodyBattery ? extra("Body Battery", loadBodyBattery(this.ctx, start, end)) : undefined,
      needStress ? extra("Stress", loadStress(this.ctx, start, end)) : undefined,
    ]);

    return eachDay(start, end).map((date) => {
      const s = summaries.get(date);
      const h = hrv.get(date);
      const sl = sleep.get(date);
      const bb = bodyBattery?.get(date);
      const wake = s?.body_battery_at_wake ?? null;
      return {
        date,
        rhr_bpm: s?.rhr_bpm ?? sl?.sleep_rhr_bpm ?? null,
        hrv_ms: h?.hrv_ms ?? sl?.sleep_hrv_ms ?? null,
        hrv_weekly_avg_ms: h?.hrv_weekly_avg_ms ?? null,
        hrv_status: h?.hrv_status ?? null,
        hrv_baseline_low_ms: h?.hrv_baseline_low_ms ?? null,
        hrv_baseline_high_ms: h?.hrv_baseline_high_ms ?? null,
        sleep_min: sl?.sleep_min ?? null,
        sleep_score: sl?.sleep_score ?? null,
        deep_min: sl?.deep_min ?? null,
        light_min: sl?.light_min ?? null,
        rem_min: sl?.rem_min ?? null,
        awake_min: sl?.awake_min ?? null,
        sleep_start: sl?.sleep_start ?? null,
        sleep_end: sl?.sleep_end ?? null,
        body_battery_wake: wake ?? bb?.body_battery_morning_peak ?? null,
        body_battery_wake_estimated: wake === null && (bb?.body_battery_morning_peak ?? null) !== null,
        body_battery_high: s?.body_battery_high ?? bb?.body_battery_high ?? null,
        body_battery_low: s?.body_battery_low ?? bb?.body_battery_low ?? null,
        stress_avg: s?.stress_avg ?? stress?.get(date) ?? null,
        steps: s?.steps ?? null,
      };
    });
  }

  private static baselines(days: readonly DayMetrics[]): Baselines {
    const out = {} as Baselines;
    for (const metric of BASELINE_METRICS) out[metric] = summarize(days.map((d) => d[metric]));
    return out;
  }

  // -------------------------------------------------------------------------------------------
  // Tools

  async getReadinessToday(input: { date?: string }) {
    const date = this.date(input.date, "date");
    const yesterday = addDays(date, -1);
    // The single-night endpoint is the fullest record of last night; prefer it where it has data.
    // It is read before the extras, so trouble with those cannot cost the verdict an input.
    let detail = null as SleepDay | null;
    let yesterdayActivities = null as ActivityPage | null;
    const history = await this.days(addDays(date, -READINESS_RULES.BASELINE_DAYS), date, {
      beforeExtras: async () => {
        [detail, yesterdayActivities] = await Promise.all([
          loadSleepDetail(this.ctx, date).catch(() => null),
          loadActivities(this.ctx, { start: yesterday, end: yesterday, limit: 20 }).catch(() => null),
        ]);
      },
    });
    const day = history[history.length - 1]!;
    const previous = history[history.length - 2]!;
    // The baseline never includes the day being judged.
    const baselines = HealthService.baselines(history.slice(0, -1));

    const night = {
      sleep_min: detail?.sleep_min ?? day.sleep_min,
      sleep_score: detail?.sleep_score ?? day.sleep_score,
      deep_min: detail?.deep_min ?? day.deep_min,
      light_min: detail?.light_min ?? day.light_min,
      rem_min: detail?.rem_min ?? day.rem_min,
      awake_min: detail?.awake_min ?? day.awake_min,
      sleep_start: detail?.sleep_start ?? day.sleep_start,
      sleep_end: detail?.sleep_end ?? day.sleep_end,
    };
    const hrvMs = day.hrv_ms ?? detail?.sleep_hrv_ms ?? null;
    const rhrBpm = day.rhr_bpm ?? detail?.sleep_rhr_bpm ?? null;

    const result = assessReadiness({
      hrv_ms: hrvMs,
      rhr_bpm: rhrBpm,
      sleep_min: night.sleep_min,
      sleep_score: night.sleep_score,
      baselines,
    });

    // Context only: these two never change the verdict.
    const context = (value: number | null, baseline: Summary | null, worseWhen: "low" | "high"): MetricReading => {
      const r = reading(value, baseline);
      let flag: Flag = "unknown";
      if (r.z_score !== null) flag = (worseWhen === "low" ? r.z_score < -1.5 : r.z_score > 1.5) ? "watch" : "ok";
      return { ...r, flag };
    };

    const summary =
      `${date}: ${result.verdict.toUpperCase()}. ` +
      `HRV ${hrvMs ?? "n/a"} ms, resting HR ${rhrBpm ?? "n/a"} bpm, sleep ${hm(night.sleep_min)} (score ${night.sleep_score ?? "n/a"}), ` +
      `Body Battery at wake ${day.body_battery_wake ?? "n/a"}${day.body_battery_wake_estimated ? " (morning-peak estimate)" : ""}. ${result.reasons[0] ?? ""}`;

    return {
      date,
      time_zone: this.ctx.timeZone,
      verdict: result.verdict,
      reasons: result.reasons,
      data_status: result.data_status,
      baseline_status: result.baseline_status,
      summary,
      verdict_inputs: { source: "computed" as const, ...result.metrics },
      context_metrics: {
        source: "computed" as const,
        note: "Shown for context. They do not affect the verdict.",
        body_battery_wake: context(day.body_battery_wake, baselines.body_battery_wake, "low"),
        stress_avg_yesterday: context(previous.stress_avg, baselines.stress_avg, "high"),
      },
      last_night: { source: "garmin" as const, ...night },
      hrv: {
        source: "garmin" as const,
        overnight_avg_ms: hrvMs,
        weekly_avg_ms: day.hrv_weekly_avg_ms,
        garmin_status: day.hrv_status,
        garmin_baseline_low_ms: day.hrv_baseline_low_ms,
        garmin_baseline_high_ms: day.hrv_baseline_high_ms,
      },
      body_battery: {
        source: "garmin" as const,
        at_wake: day.body_battery_wake,
        at_wake_is_morning_peak_estimate: day.body_battery_wake_estimated,
        yesterday_high: previous.body_battery_high,
        yesterday_low: previous.body_battery_low,
      },
      yesterday: {
        source: "garmin" as const,
        date: yesterday,
        stress_avg: previous.stress_avg,
        steps: previous.steps,
        activities: yesterdayActivities?.activities ?? null,
      },
      rules: {
        source: "computed" as const,
        baseline_window_days: READINESS_RULES.BASELINE_DAYS,
        min_baseline_days: READINESS_RULES.MIN_BASELINE_DAYS,
        description:
          "HRV z < -1 amber, < -1.5 red. Resting HR > mean + 5 bpm amber, > mean + 8 red. Sleep < 6 h or score < 60 amber. Two ambers make red. " +
          "This is this server's estimate, not Garmin Training Readiness.",
      },
      warnings: this.warnings(),
    };
  }

  async getDailyMetrics(input: { start_date: string; end_date: string }) {
    const { start, end } = this.range(input.start_date, input.end_date, LIMITS.DAILY_METRICS_MAX_DAYS);
    const days = await this.days(start, end);
    const rows = days.map((d) => ({
      date: d.date,
      rhr_bpm: d.rhr_bpm,
      hrv_ms: d.hrv_ms,
      sleep_min: d.sleep_min,
      sleep_score: d.sleep_score,
      body_battery_wake: d.body_battery_wake,
      body_battery_wake_estimated: d.body_battery_wake_estimated,
      body_battery_high: d.body_battery_high,
      body_battery_low: d.body_battery_low,
      stress_avg: d.stress_avg,
      steps: d.steps,
    }));
    const withData = rows.filter((r) => Object.entries(r).some(([k, v]) => k !== "date" && typeof v === "number")).length;
    return {
      start_date: start,
      end_date: end,
      source: "garmin" as const,
      note: "`body_battery_wake_estimated: true` means the value is the morning peak (03:00 to 12:00), standing in for a level at wake that Garmin does not give.",
      summary: `${rows.length} days from ${start} to ${end}; ${withData} have data.`,
      days: rows,
      warnings: this.warnings(),
    };
  }

  async getSleep(input: { start_date: string; end_date: string }) {
    const { start, end } = this.range(input.start_date, input.end_date, LIMITS.SLEEP_MAX_DAYS);
    const nights = (await loadSleep(this.ctx, start, end)).entries();
    const rows = [...nights]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, n]) => ({
        date,
        sleep_min: n.sleep_min,
        sleep_score: n.sleep_score,
        deep_min: n.deep_min,
        light_min: n.light_min,
        rem_min: n.rem_min,
        awake_min: n.awake_min,
        sleep_start: n.sleep_start,
        sleep_end: n.sleep_end,
      }));
    const avg = summarize(rows.map((r) => r.sleep_min));
    return {
      start_date: start,
      end_date: end,
      source: "garmin" as const,
      note: "`date` is the morning the night ended on. Times are UTC.",
      summary: `${rows.length} nights from ${start} to ${end}; average ${hm(avg ? avg.mean : null)}.`,
      nights: rows,
    };
  }

  async getSleepTrend(input: { days?: number }) {
    const recentDays = input.days ?? 14;
    if (!Number.isInteger(recentDays) || recentDays < 3 || recentDays > LIMITS.SLEEP_TREND_MAX_DAYS) {
      throw new InputError(`days must be a whole number from 3 to ${LIMITS.SLEEP_TREND_MAX_DAYS}.`);
    }
    const end = this.today;
    const recentStart = addDays(end, -(recentDays - 1));
    const baselineStart = addDays(recentStart, -READINESS_RULES.BASELINE_DAYS);
    const nights = await loadSleep(this.ctx, baselineStart, end);
    const pickRange = (from: IsoDate, to: IsoDate) => eachDay(from, to).map((d) => nights.get(d));
    const recent = pickRange(recentStart, end);
    const baseline = pickRange(baselineStart, addDays(recentStart, -1));

    const metrics = ["sleep_min", "sleep_score", "deep_min", "rem_min", "awake_min"] as const;
    const trend = Object.fromEntries(
      metrics.map((metric) => {
        const r = summarize(recent.map((n) => n?.[metric]));
        const b = summarize(baseline.map((n) => n?.[metric]));
        return [
          metric,
          {
            recent_avg: r ? round(r.mean, 1) : null,
            recent_nights: r?.n ?? 0,
            baseline_avg: b ? round(b.mean, 1) : null,
            baseline_nights: b?.n ?? 0,
            delta_pct: r && b && b.mean !== 0 ? round(((r.mean - b.mean) / b.mean) * 100, 1) : null,
          },
        ];
      }),
    ) as Record<(typeof metrics)[number], { recent_avg: number | null; recent_nights: number; baseline_avg: number | null; baseline_nights: number; delta_pct: number | null }>;

    const d = trend.sleep_min;
    return {
      source: "computed" as const,
      recent: { start_date: recentStart, end_date: end, days: recentDays },
      baseline: { start_date: baselineStart, end_date: addDays(recentStart, -1), days: READINESS_RULES.BASELINE_DAYS },
      summary:
        d.recent_avg === null
          ? `No sleep data in the last ${recentDays} days.`
          : `Last ${recentDays} days: ${hm(d.recent_avg)} a night versus ${hm(d.baseline_avg)} over the ${READINESS_RULES.BASELINE_DAYS} days before (${d.delta_pct ?? "n/a"}%).`,
      trend,
    };
  }

  async getHrv(input: { start_date: string; end_date: string }) {
    const { start, end } = this.range(input.start_date, input.end_date, LIMITS.HRV_MAX_DAYS);
    const map = await loadHrv(this.ctx, start, end);
    const rows = [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, h]) => ({ date, ...h }));
    const avg = summarize(rows.map((r) => r.hrv_ms));
    return {
      start_date: start,
      end_date: end,
      source: "garmin" as const,
      note: "`hrv_ms` is the overnight average for the night ending on `date`. `hrv_status` and the baseline band are Garmin's own.",
      summary: `${rows.length} nights from ${start} to ${end}; average overnight HRV ${avg ? round(avg.mean, 1) : "n/a"} ms.`,
      nights: rows,
    };
  }

  async getActivities(input: { start_date: string; end_date: string; activity_type?: string; limit?: number }) {
    const { start, end } = this.range(input.start_date, input.end_date, LIMITS.ACTIVITIES_MAX_DAYS);
    const limit = input.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > LIMITS.ACTIVITIES_MAX) {
      throw new InputError(`limit must be a whole number from 1 to ${LIMITS.ACTIVITIES_MAX}.`);
    }
    const page = await loadActivities(this.ctx, { start, end, activityType: input.activity_type, limit });
    return {
      start_date: start,
      end_date: end,
      source: "garmin" as const,
      summary:
        `${page.activities.length} activities from ${start} to ${end}` +
        (page.truncated ? `, newest first; the limit of ${limit} was reached, so older ones in the range are not shown.` : "."),
      truncated: page.truncated,
      activities: page.activities,
    };
  }

  async getActivity(input: { activity_id: string | number }) {
    const id = String(input.activity_id);
    if (!/^[1-9]\d{0,19}$/.test(id)) throw new InputError("activity_id must be a positive whole number.");
    const raw = await loadActivityRaw(this.ctx, id);
    return { source: "garmin" as const, summary: `Activity ${id} as Garmin Connect stores it.`, activity: raw };
  }

  async getTrainingLoad(input: { days?: number }) {
    const days = input.days ?? LOAD_RULES.CHRONIC_DAYS;
    if (!Number.isInteger(days) || days < LOAD_RULES.ACUTE_DAYS || days > LIMITS.LOAD_MAX_DAYS) {
      throw new InputError(`days must be a whole number from ${LOAD_RULES.ACUTE_DAYS} to ${LIMITS.LOAD_MAX_DAYS}.`);
    }
    const end = this.today;
    const window = Math.max(days, LOAD_RULES.CHRONIC_DAYS);
    const start = addDays(end, -(window - 1));

    const [page, profile, summaries] = await Promise.all([
      loadActivities(this.ctx, { start, end, limit: LIMITS.ACTIVITIES_MAX }),
      loadHeartRateProfile(this.ctx).catch(() => null),
      loadDailySummaries(this.ctx, addDays(end, -READINESS_RULES.BASELINE_DAYS), end),
    ]);

    const restHr = summarize([...summaries.values()].map((s) => s.rhr_bpm));
    const observedMax = Math.max(0, ...page.activities.map((a) => a.max_hr_bpm ?? 0));
    const profileMax = profile?.max_hr_bpm && profile.max_hr_bpm > 0 ? profile.max_hr_bpm : null;
    const maxHr = profileMax ?? (observedMax > 0 ? observedMax : null);
    const maxHrSource = profileMax !== null ? "garmin_heart_rate_zones" : observedMax > 0 ? "highest_seen_in_window" : "unavailable";

    const scored = page.activities.map((a: Activity) => ({
      ...a,
      trimp: banisterTrimp(a.duration_min, a.avg_hr_bpm, restHr ? restHr.mean : null, maxHr, this.sex),
    }));
    const perDay = new Map<IsoDate, number>();
    for (const a of scored) if (a.date && a.trimp !== null) perDay.set(a.date, (perDay.get(a.date) ?? 0) + a.trimp);
    const series = eachDay(start, end).map((date) => ({ date, trimp: round(perDay.get(date) ?? 0, 1) }));
    // The list is newest first, so a truncated one is missing its oldest activities. If what is
    // missing falls inside the 28 days the ratio uses, the chronic average would be too low and
    // the ratio too high: better none than a wrong one.
    const chronicStart = addDays(end, -(LOAD_RULES.CHRONIC_DAYS - 1));
    const oldestListed = page.activities.reduce<IsoDate | null>((min, a) => (a.date && (min === null || a.date < min) ? a.date : min), null);
    const incomplete = page.truncated && (oldestListed === null || oldestListed >= chronicStart);
    const computed = acuteChronicRatio(series.map((d) => d.trimp));
    const ratio = incomplete ? { acute_daily_avg: null, chronic_daily_avg: null, ratio: null, band: "unknown" as const } : computed;
    const unscored = scored.filter((a) => a.trimp === null).length;

    return {
      source: "computed" as const,
      note:
        "Banister TRIMP from each activity's duration and average heart rate. This server's estimate, not Garmin's Training Status or load. " +
        "Activities without heart rate count as zero.",
      as_of: end,
      summary:
        incomplete
          ? `The activity list stops at ${LIMITS.ACTIVITIES_MAX} and does not cover the last ${LOAD_RULES.CHRONIC_DAYS} days, so no ratio is given.`
          : ratio.ratio === null
          ? `Not enough scored activity in the last ${LOAD_RULES.CHRONIC_DAYS} days to compare acute with chronic load.`
          : `Acute:chronic load ratio ${ratio.ratio} (${ratio.band}): ${ratio.acute_daily_avg} TRIMP a day over 7 days versus ${ratio.chronic_daily_avg} over 28.`,
      truncation_note:
        page.truncated && !incomplete
          ? `The activity list stops at ${LIMITS.ACTIVITIES_MAX}: days before ${oldestListed} show less load than they had. The ratio is not affected.`
          : null,
      acute_chronic: {
        acute_days: LOAD_RULES.ACUTE_DAYS,
        chronic_days: LOAD_RULES.CHRONIC_DAYS,
        ...ratio,
        bands: `below ${LOAD_RULES.RATIO_LOW} low, up to ${LOAD_RULES.RATIO_HIGH} steady, up to ${LOAD_RULES.RATIO_VERY_HIGH} high, above very high (rules of thumb)`,
      },
      inputs: {
        resting_hr_bpm: restHr ? round(restHr.mean, 1) : null,
        max_hr_bpm: maxHr,
        max_hr_source: maxHrSource,
        coefficients: this.sex,
        activities_scored: scored.length - unscored,
        activities_without_heart_rate: unscored,
        activity_list_truncated: page.truncated,
      },
      daily: series.slice(-days),
      activities: scored
        .filter((a) => a.date !== null && a.date >= addDays(end, -(days - 1)))
        .map((a) => ({ date: a.date, type: a.type, name: a.name, duration_min: a.duration_min, avg_hr_bpm: a.avg_hr_bpm, trimp: a.trimp })),
    };
  }

  async getBaselines() {
    const end = addDays(this.today, -1);
    const start = addDays(end, -(READINESS_RULES.BASELINE_DAYS - 1));
    const baselines = HealthService.baselines(await this.days(start, end));
    const building = BASELINE_METRICS.filter((m) => (baselines[m]?.n ?? 0) < READINESS_RULES.MIN_BASELINE_DAYS);
    return {
      source: "computed" as const,
      start_date: start,
      end_date: end,
      window_days: READINESS_RULES.BASELINE_DAYS,
      min_days_to_trust: READINESS_RULES.MIN_BASELINE_DAYS,
      summary:
        building.length === 0
          ? `Baselines over ${start} to ${end} (today excluded) are ready for every metric.`
          : `Baseline still building for: ${building.join(", ")} (fewer than ${READINESS_RULES.MIN_BASELINE_DAYS} valid days).`,
      baselines: {
        hrv_ms: publicSummary(baselines.hrv_ms),
        rhr_bpm: publicSummary(baselines.rhr_bpm),
        sleep_min: publicSummary(baselines.sleep_min),
        sleep_score: publicSummary(baselines.sleep_score),
        body_battery_wake: publicSummary(baselines.body_battery_wake),
        stress_avg: publicSummary(baselines.stress_avg),
      },
      warnings: this.warnings(),
    };
  }

  /** Is the whole chain alive, and is Garmin still shaped the way the extractors expect? */
  async healthCheck() {
    const checkedAt = this.now().toISOString();
    let tokenOk = false;
    let tokenHoursLeft: number | null = null;
    let error: string | null = null;
    let lastDataDate: IsoDate | null = null;
    let coverage: Record<string, boolean> | null = null;

    try {
      // A real exchange and a real data call, never the cache: this tool exists to answer
      // "does the key still work right now".
      const token = await this.tokens.token({ forceRefresh: true });
      tokenOk = true;
      tokenHoursLeft = roundOrNull((token.expiresAt - this.now().getTime() / 1000) / 3600, 1);
      await this.ctx.client.get("/usersummary-service/v2/dailysummaries", { startDate: this.today, endDate: this.today });
      // Strict: here a failing endpoint is the news, not something to work around.
      const recent = await this.days(addDays(this.today, -6), this.today, { strict: true });
      const latest = [...recent].reverse().find((d) => d.hrv_ms !== null || d.sleep_min !== null || d.rhr_bpm !== null);
      if (latest) {
        lastDataDate = latest.date;
        const fields = ["rhr_bpm", "hrv_ms", "sleep_min", "sleep_score", "body_battery_wake", "body_battery_high", "stress_avg", "steps"] as const;
        // Over the whole week, so a metric that is simply not in yet today does not read as drift.
        coverage = Object.fromEntries(fields.map((f) => [f, recent.some((d) => d[f] !== null)]));
      }
    } catch (e) {
      // Only messages this server wrote itself are shown; anything else could carry internals.
      error = e instanceof GarminError ? e.message : `Unexpected internal error (${e instanceof Error ? e.name : "unknown"}).`;
      if (e instanceof GarminError && e.kind === "key_invalid") tokenOk = false;
    }

    const missing = coverage ? Object.entries(coverage).filter(([, ok]) => !ok).map(([k]) => k) : [];
    const ok = tokenOk && error === null && lastDataDate !== null;
    return {
      ok,
      source: "computed" as const,
      summary: !tokenOk
        ? `Not healthy: ${error}`
        : error
          ? `Garmin key works, but reading data failed: ${error}`
          : lastDataDate === null
            ? "Garmin key works, but no data came back for the last 7 days. Has the watch synced?"
            : `Healthy. Latest data: ${lastDataDate}.` +
              (missing.length ? ` Not found in the last 7 days: ${missing.join(", ")} (not recorded, or Garmin changed a field name).` : ""),
      server_version: SERVER_VERSION,
      checked_at: checkedAt,
      today: this.today,
      time_zone: this.ctx.timeZone,
      garmin_key_exchange_ok: tokenOk,
      garmin_token_hours_left: tokenHoursLeft,
      garmin_key_expires: this.keyExpires,
      garmin_key_days_left: this.keyExpires ? diffDays(this.today, this.keyExpires) : null,
      last_data_date: lastDataDate,
      metrics_found_last_7_days: coverage,
      garmin_calls_this_request: this.ctx.client.requestCount + this.tokens.exchangeCount,
      cache_this_request: { ...this.cacheStats },
      error,
      warnings: this.warnings(),
    };
  }
}
