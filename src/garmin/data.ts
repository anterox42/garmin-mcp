/**
 * Cached, range-aware reads of each Garmin data set, returned as our own per-day records.
 *
 * What is cached is the extracted record, not Garmin's payload: entries stay small, and a warm
 * request costs a few decryptions instead of megabytes of JSON parsing.
 */
import { alignedBlocks, diffDays, type DateRange, type IsoDate } from "../core/dates.js";
import type { KeyValueStore } from "../platform/store.js";
import type { GarminClient } from "./client.js";
import {
  dayRecords,
  extractActivity,
  extractBodyBattery,
  extractDailySummary,
  extractHeartRateProfile,
  extractHrv,
  extractSleep,
  extractStress,
  objectList,
  type Activity,
  type BodyBatteryDay,
  type DailySummaryDay,
  type HeartRateProfile,
  type HrvDay,
  type SleepDay,
} from "./extract.js";

/** Bump when an extractor changes, so records cached by an older version are not served. */
const EXTRACT_VERSION = 3;

/** Data for the last few days still changes as the watch syncs. */
const FRESH_TTL_SECONDS = 10 * 60;
/** A day or so old: a late sync or an edited activity can still change it. */
const SETTLED_TTL_SECONDS = 24 * 60 * 60;
const SETTLED_AFTER_DAYS = 3;
/** Two weeks old: it no longer changes, and a week keeps Garmin calls and KV writes rare. */
const ARCHIVE_TTL_SECONDS = 7 * 24 * 60 * 60;
const ARCHIVE_AFTER_DAYS = 14;
/** While today's record is not in yet, look again soon: "sync the watch and ask again" has to work. */
const WAITING_TTL_SECONDS = 60;
const PROFILE_TTL_SECONDS = 24 * 60 * 60;

/**
 * Days per call. Garmin publishes no limits; the reference project observed (Oct 2026) 180 days
 * for daily summaries and HRV, 28 for sleep summaries and Body Battery, 7 for stress, and an
 * empty 400 above them. We stay at or below those, and lower for daily summaries because each
 * day is a large record.
 */
export const MAX_DAYS = {
  dailySummaries: 60,
  hrv: 90,
  sleep: 28,
  bodyBattery: 28,
  stress: 7,
} as const;

export const ACTIVITY_PAGE_SIZE = 50;

export interface DataContext {
  client: GarminClient;
  cache: KeyValueStore;
  /** Today in the owner's time zone. */
  today: IsoDate;
  timeZone: string;
}

type DayMap<T> = Map<IsoDate, T>;

function ttlFor(lastDate: IsoDate, today: IsoDate): number {
  const age = diffDays(lastDate, today);
  return age >= ARCHIVE_AFTER_DAYS ? ARCHIVE_TTL_SECONDS : age >= SETTLED_AFTER_DAYS ? SETTLED_TTL_SECONDS : FRESH_TTL_SECONDS;
}

async function cached<T>(ctx: DataContext, key: string, ttl: number | ((value: T) => number), load: () => Promise<T>): Promise<T> {
  const fullKey = `v${EXTRACT_VERSION}:${key}`;
  const hit = await ctx.cache.get(fullKey);
  if (hit !== null) {
    try {
      return JSON.parse(hit) as T;
    } catch {
      // fall through and reload
    }
  }
  const value = await load();
  // A failed write (KV's daily quota, say) must not fail the read that just succeeded.
  await ctx.cache.put(fullKey, JSON.stringify(value), typeof ttl === "function" ? ttl(value) : ttl).catch(() => {});
  return value;
}

interface RangeSource<T> {
  name: string;
  maxDays: number;
  fetch(client: GarminClient, range: DateRange): Promise<unknown>;
  extract(record: unknown, ctx: DataContext): T;
  /** Has the day's main figure arrived? A record can exist for today before the watch has synced. */
  arrived(day: T): boolean;
}

async function loadRange<T>(ctx: DataContext, source: RangeSource<T>, start: IsoDate, end: IsoDate): Promise<DayMap<T>> {
  const out: DayMap<T> = new Map();
  if (diffDays(start, end) < 0) return out;
  for (const block of alignedBlocks(start, end, source.maxDays, ctx.today)) {
    const ttl = (entries: Array<[IsoDate, T]>) =>
      block.end >= ctx.today && !entries.some(([date, day]) => date === ctx.today && source.arrived(day))
        ? WAITING_TTL_SECONDS
        : ttlFor(block.end, ctx.today);
    const days = await cached(ctx, `${source.name}:${block.start}:${block.end}`, ttl, async () => {
      const payload = await source.fetch(ctx.client, block);
      const entries: Array<[IsoDate, T]> = dayRecords(payload).map(({ date, record }) => [date, source.extract(record, ctx)]);
      return entries;
    });
    for (const [date, value] of days) {
      if (date >= start && date <= end) out.set(date, value);
    }
  }
  return out;
}

const dailySummaries: RangeSource<DailySummaryDay> = {
  name: "summary",
  maxDays: MAX_DAYS.dailySummaries,
  fetch: (client, r) => client.get("/usersummary-service/v2/dailysummaries", { startDate: r.start, endDate: r.end }),
  extract: extractDailySummary,
  arrived: (day) => day.rhr_bpm !== null,
};

const hrv: RangeSource<HrvDay> = {
  name: "hrv",
  maxDays: MAX_DAYS.hrv,
  fetch: (client, r) => client.get(`/hrv-service/hrv/daily/${r.start}/${r.end}`),
  extract: extractHrv,
  arrived: (day) => day.hrv_ms !== null,
};

const sleep: RangeSource<SleepDay> = {
  name: "sleep",
  maxDays: MAX_DAYS.sleep,
  fetch: (client, r) => client.get("/sleep-service/sleep/dailySleepSummariesByDate", { startDate: r.start, endDate: r.end }),
  extract: extractSleep,
  arrived: (day) => day.sleep_min !== null,
};

const bodyBattery: RangeSource<BodyBatteryDay> = {
  name: "bb",
  maxDays: MAX_DAYS.bodyBattery,
  fetch: (client, r) => client.get("/wellness-service/wellness/bodyBattery/reports/daily", { startDate: r.start, endDate: r.end }),
  extract: (record, ctx) => extractBodyBattery(record, ctx.timeZone),
  // Context only, and null all day when the watch was off overnight: not worth asking every minute.
  arrived: () => true,
};

const stress: RangeSource<number | null> = {
  name: "stress",
  maxDays: MAX_DAYS.stress,
  fetch: (client, r) => client.get(`/usersummary-service/stats/stress/daily/${r.start}/${r.end}`),
  extract: extractStress,
  // Today's stress average is never final; the ordinary short lifetime is right for it.
  arrived: () => true,
};

export const loadDailySummaries = (ctx: DataContext, start: IsoDate, end: IsoDate) => loadRange(ctx, dailySummaries, start, end);
export const loadHrv = (ctx: DataContext, start: IsoDate, end: IsoDate) => loadRange(ctx, hrv, start, end);
export const loadSleep = (ctx: DataContext, start: IsoDate, end: IsoDate) => loadRange(ctx, sleep, start, end);
export const loadBodyBattery = (ctx: DataContext, start: IsoDate, end: IsoDate) => loadRange(ctx, bodyBattery, start, end);
export const loadStress = (ctx: DataContext, start: IsoDate, end: IsoDate) => loadRange(ctx, stress, start, end);

/** One night in full. Richer than the range summary, and the source of truth for "last night". */
export function loadSleepDetail(ctx: DataContext, date: IsoDate): Promise<SleepDay> {
  const ttl = (night: SleepDay) => (date >= ctx.today && night.sleep_min === null ? WAITING_TTL_SECONDS : ttlFor(date, ctx.today));
  return cached(ctx, `sleep-detail:${date}`, ttl, async () =>
    extractSleep(await ctx.client.get("/sleep-service/sleep/dailySleep", { date })),
  );
}

export function loadHeartRateProfile(ctx: DataContext): Promise<HeartRateProfile> {
  return cached(ctx, "hr-profile", PROFILE_TTL_SECONDS, async () =>
    extractHeartRateProfile(await ctx.client.get("/biometric-service/heartRateZones/v2")),
  );
}

export interface ActivityQuery {
  start: IsoDate;
  end: IsoDate;
  activityType?: string;
  /** Most activities to return, newest first. */
  limit: number;
}

export interface ActivityPage {
  activities: Activity[];
  /** True when the limit was reached and older activities in the range may exist. */
  truncated: boolean;
}

export function loadActivities(ctx: DataContext, query: ActivityQuery): Promise<ActivityPage> {
  const key = `activities:${query.start}:${query.end}:${query.activityType ?? "*"}:${query.limit}`;
  // Activities can be edited or deleted long after the day, so they are never archived for a week.
  return cached(ctx, key, Math.min(ttlFor(query.end, ctx.today), SETTLED_TTL_SECONDS), async () => {
    const activities: Activity[] = [];
    let truncated = false;
    let offset = 0;
    while (activities.length < query.limit) {
      const pageSize = Math.min(ACTIVITY_PAGE_SIZE, query.limit - activities.length);
      const payload = await ctx.client.get("/activitylist-service/activities/search/activities", {
        start: offset,
        limit: pageSize,
        startDate: query.start,
        endDate: query.end,
        activityType: query.activityType,
      });
      const rows = objectList(payload);
      offset += rows.length;
      for (const row of rows) {
        const activity = extractActivity(row);
        if (activity) activities.push(activity);
      }
      if (rows.length < pageSize) break;
      if (activities.length >= query.limit) {
        // A full last page. Ask for one more activity to learn whether the range really has more.
        // If that question cannot be answered, keep what was read and assume there is more.
        truncated = await ctx.client
          .get("/activitylist-service/activities/search/activities", {
            start: offset,
            limit: 1,
            startDate: query.start,
            endDate: query.end,
            activityType: query.activityType,
          })
          .then((beyond) => objectList(beyond).length > 0)
          .catch(() => true);
      }
    }
    return { activities, truncated };
  });
}

/** One activity, exactly as Garmin returns it. Not cached: it is rarely asked for twice. */
export function loadActivityRaw(ctx: DataContext, activityId: string): Promise<unknown> {
  return ctx.client.get(`/activity-service/activity/${activityId}`);
}
