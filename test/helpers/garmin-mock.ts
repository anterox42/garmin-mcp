/**
 * A stand-in for the Garmin Connect Personal API, for tests and local end-to-end runs.
 *
 * All data is synthetic and generated from the date, so runs are repeatable. Payloads follow the
 * shapes Garmin Connect is known to use (and nest the daily summary the way the v2 endpoint
 * does), and the mock enforces the same per-call range limits Garmin was observed to.
 */
import { addDays, diffDays, eachDay, isIsoDate, type IsoDate } from "../../src/core/dates.js";

export interface SyntheticDay {
  rhr: number | null;
  hrv: number | null;
  sleepSeconds: number | null;
  sleepScore: number | null;
  stress: number | null;
  steps: number | null;
  bodyBatteryWake: number | null;
  activities: Array<{ type: string; minutes: number; avgHr: number | null; maxHr: number | null }>;
}

export interface GarminMockOptions {
  /** Days after this have no data. */
  today: IsoDate;
  /** First day with data. Default: 400 days before today. */
  firstDay?: IsoDate;
  /** Change or blank out individual days. */
  overrides?: Record<IsoDate, Partial<SyntheticDay>>;
  /** Milliseconds since the epoch. Default: Date.now. */
  now?: () => number;
  /** Leave Body Battery and stress out of the daily summary, to exercise the fallbacks. */
  sparseSummary?: boolean;
  /** Serve the older flat summary, which includes Body Battery at wake. */
  legacySummary?: boolean;
  apiKey?: string;
  /** How long an issued token lives. Default: 24 hours. */
  tokenLifetimeSeconds?: number;
}

export interface GarminMock {
  fetch: typeof fetch;
  /** `METHOD path?query` of every request, in order. */
  requests: string[];
  dataRequests(): string[];
  tokenRequests(): string[];
  /** Queue a status to answer the next data request with, instead of data. */
  failNext(status: number, times?: number): void;
  /** Reject every token issued so far, as if it had been revoked. */
  revokeTokens(): void;
  day(date: IsoDate): SyntheticDay;
}

export const MOCK_API_KEY = "test-personal-api-key";

const LIMITS = { summaries: 180, hrv: 180, sleep: 28, bodyBattery: 28, stress: 7, activityPage: 50 };

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967296;
}

function baseDay(date: IsoDate): SyntheticDay {
  const r = (salt: string) => hash(`${date}:${salt}`);
  const trained = r("trained") > 0.55;
  return {
    rhr: 48 + Math.round(r("rhr") * 6),
    hrv: 62 + Math.round(r("hrv") * 16),
    sleepSeconds: (7 * 60 + Math.round(r("sleep") * 60)) * 60,
    sleepScore: 72 + Math.round(r("score") * 18),
    stress: 24 + Math.round(r("stress") * 14),
    steps: 6000 + Math.round(r("steps") * 6000),
    bodyBatteryWake: 70 + Math.round(r("bb") * 25),
    activities: trained ? [{ type: r("type") > 0.5 ? "running" : "cycling", minutes: 40 + Math.round(r("min") * 50), avgHr: 135 + Math.round(r("hr") * 20), maxHr: 165 + Math.round(r("max") * 15) }] : [],
  };
}

const b64url = (value: string) => btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function makeJwt(expSeconds: number, id = "t"): string {
  return `${b64url(JSON.stringify({ alg: "none" }))}.${b64url(JSON.stringify({ exp: expSeconds, jti: id }))}.signature`;
}

const json = (body: unknown, status = 200) =>
  new Response(body === null ? "" : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export function createGarminMock(options: GarminMockOptions): GarminMock {
  const now = options.now ?? Date.now;
  const firstDay = options.firstDay ?? addDays(options.today, -400);
  const apiKey = options.apiKey ?? MOCK_API_KEY;
  const requests: string[] = [];
  const failures: number[] = [];
  let valid = new Set<string>();
  let issued = 0;

  const day = (date: IsoDate): SyntheticDay => ({ ...baseDay(date), ...(options.overrides?.[date] ?? {}) });
  const has = (date: IsoDate) => date >= firstDay && date <= options.today;
  const datesIn = (start: IsoDate, end: IsoDate) => eachDay(start, end).filter(has);
  const tooLong = (start: string, end: string, max: number) => !isIsoDate(start) || !isIsoDate(end) || diffDays(start, end) + 1 > max || diffDays(start, end) < 0;

  const summaryRecord = (date: IsoDate) => {
    const d = day(date);
    // The flat names of the older summary, which also carried a level at wake.
    if (options.legacySummary) {
      return {
        calendarDate: date,
        restingHeartRate: d.rhr,
        totalSteps: d.steps,
        averageStressLevel: d.stress ?? -1,
        bodyBatteryHighestValue: d.bodyBatteryWake,
        bodyBatteryLowestValue: d.bodyBatteryWake === null ? null : 18,
        bodyBatteryAtWakeTime: d.bodyBatteryWake,
      };
    }
    // The v2 summary's key names as observed in December 2026. Values are synthetic.
    return {
      calendarDate: date,
      uuid: `synthetic-${date}`,
      heartRate: { minValue: d.rhr === null ? null : d.rhr - 3, maxValue: 150, restingValue: d.rhr },
      movement: { steps: { goal: 8000, value: d.steps, distanceInMeters: 5000 }, pushes: {} },
      ...(options.sparseSummary
        ? {}
        : {
            stress: { avgLevel: d.stress ?? -1, maxLevel: 90 },
            bodyBattery: {
              minValue: d.bodyBatteryWake === null ? null : 18,
              maxValue: d.bodyBatteryWake,
              latestValue: 30,
              featureVersion: "3.0",
            },
          }),
    };
  };

  const sleepRecord = (date: IsoDate) => {
    const d = day(date);
    if (d.sleepSeconds === null) return null;
    const end = Date.parse(`${date}T06:30:00Z`);
    return {
      calendarDate: date,
      sleepTimeSeconds: d.sleepSeconds,
      deepSleepSeconds: Math.round(d.sleepSeconds * 0.2),
      lightSleepSeconds: Math.round(d.sleepSeconds * 0.55),
      remSleepSeconds: Math.round(d.sleepSeconds * 0.25),
      awakeSleepSeconds: 900,
      sleepStartTimestampGMT: end - d.sleepSeconds * 1000 - 900_000,
      sleepEndTimestampGMT: end,
      sleepScores: { overall: { value: d.sleepScore, qualifierKey: "GOOD" } },
    };
  };

  const activityRecords = (start: IsoDate, end: IsoDate, type?: string) =>
    datesIn(start, end)
      .reverse()
      .flatMap((date) =>
        day(date).activities.map((a, i) => ({
          activityId: Number(date.replaceAll("-", "")) * 10 + i,
          activityName: `${a.type} ${date}`,
          startTimeLocal: `${date} 18:0${i}:00`,
          activityType: { typeKey: a.type, typeId: 1 },
          duration: a.minutes * 60,
          distance: a.minutes * 180,
          averageHR: a.avgHr,
          maxHR: a.maxHr,
          aerobicTrainingEffect: 3.1,
          anaerobicTrainingEffect: 0.4,
          activityTrainingLoad: 120,
          calories: a.minutes * 11,
          elevationGain: 85,
        })),
      )
      .filter((a) => !type || a.activityType.typeKey === type);

  function data(url: URL): Response {
    const path = url.pathname;
    const q = url.searchParams;
    let m: RegExpExecArray | null;

    if (path === "/usersummary-service/v2/dailysummaries") {
      const [s, e] = [q.get("startDate") ?? "", q.get("endDate") ?? ""];
      if (tooLong(s, e, LIMITS.summaries)) return json(null, 400);
      return json({ data: datesIn(s, e).map(summaryRecord) });
    }
    if ((m = /^\/hrv-service\/hrv\/daily\/([\d-]+)\/([\d-]+)$/.exec(path))) {
      if (tooLong(m[1]!, m[2]!, LIMITS.hrv)) return json(null, 400);
      return json({
        hrvSummaries: datesIn(m[1]!, m[2]!)
          .filter((date) => day(date).hrv !== null)
          .map((date) => ({
            calendarDate: date,
            weeklyAvg: 68,
            lastNightAvg: day(date).hrv,
            lastNight5MinHigh: (day(date).hrv ?? 0) + 25,
            baseline: { lowUpper: 55, balancedLow: 60, balancedUpper: 80, markerValue: 0.4 },
            status: "BALANCED",
            feedbackPhrase: "HRV_BALANCED_2",
          })),
        userProfilePk: 1,
      });
    }
    if (path === "/sleep-service/sleep/dailySleepSummariesByDate") {
      const [s, e] = [q.get("startDate") ?? "", q.get("endDate") ?? ""];
      if (tooLong(s, e, LIMITS.sleep)) return json(null, 400);
      return json(datesIn(s, e).map(sleepRecord).filter(Boolean));
    }
    if (path === "/sleep-service/sleep/dailySleep") {
      const date = q.get("date") ?? "";
      if (!isIsoDate(date)) return json(null, 400);
      const record = has(date) ? sleepRecord(date) : null;
      const d = day(date);
      return json(record ? { dailySleepDTO: record, restingHeartRate: d.rhr, avgOvernightHrv: d.hrv, hrvStatus: "BALANCED" } : { dailySleepDTO: { calendarDate: date } });
    }
    if (path === "/wellness-service/wellness/bodyBattery/reports/daily") {
      const [s, e] = [q.get("startDate") ?? "", q.get("endDate") ?? ""];
      if (tooLong(s, e, LIMITS.bodyBattery)) return json(null, 400);
      return json(
        datesIn(s, e)
          .filter((date) => day(date).bodyBatteryWake !== null)
          .map((date) => {
            const wake = day(date).bodyBatteryWake!;
            const at = (time: string) => Date.parse(`${date}T${time}:00Z`);
            return {
              date,
              charged: 60,
              drained: 55,
              bodyBatteryValueDescriptorDTOList: [
                { bodyBatteryValueDescriptorIndex: 0, bodyBatteryValueDescriptorKey: "timestamp" },
                { bodyBatteryValueDescriptorIndex: 1, bodyBatteryValueDescriptorKey: "bodyBatteryLevel" },
              ],
              bodyBatteryValuesArray: [
                [at("00:30"), 40],
                [at("05:45"), wake],
                [at("13:00"), 45],
                [at("21:00"), 18],
              ],
            };
          }),
      );
    }
    if ((m = /^\/usersummary-service\/stats\/stress\/daily\/([\d-]+)\/([\d-]+)$/.exec(path))) {
      if (tooLong(m[1]!, m[2]!, LIMITS.stress)) return json(null, 400);
      return json(datesIn(m[1]!, m[2]!).map((date) => ({ calendarDate: date, values: { overallStressLevel: day(date).stress ?? -1 } })));
    }
    if (path === "/activitylist-service/activities/search/activities") {
      const limit = Number(q.get("limit") ?? 20);
      const start = Number(q.get("start") ?? 0);
      if (limit > LIMITS.activityPage) return json(null, 500);
      const all = activityRecords(q.get("startDate") ?? firstDay, q.get("endDate") ?? options.today, q.get("activityType") ?? undefined);
      return json(all.slice(start, start + limit));
    }
    if ((m = /^\/activity-service\/activity\/(\d+)$/.exec(path))) {
      return json({ activityId: Number(m[1]), activityName: "Synthetic activity", summaryDTO: { duration: 3600, averageHR: 140 } });
    }
    if (path === "/biometric-service/heartRateZones/v2") {
      return json([{ sport: "DEFAULT", trainingMethod: "HR_MAX", maxHeartRateUsed: 186, restingHeartRateUsed: 50, lactateThresholdHeartRateUsed: 168 }]);
    }
    return json(null, 404);
  }

  const mock: GarminMock = {
    requests,
    dataRequests: () => requests.filter((r) => r.startsWith("GET ")),
    tokenRequests: () => requests.filter((r) => r.startsWith("POST ")),
    failNext: (status, times = 1) => {
      for (let i = 0; i < times; i++) failures.push(status);
    },
    revokeTokens: () => {
      valid = new Set();
    },
    day,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input as RequestInfo, init);
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.pathname}${url.search}`);
      const authorization = request.headers.get("authorization") ?? "";

      if (url.pathname === "/personalapitoken-service/personal-api/personal-api-key/token") {
        if (request.method !== "POST" || authorization !== `ApiKey ${apiKey}`) return new Response("", { status: 401 });
        const token = makeJwt(Math.floor(now() / 1000) + (options.tokenLifetimeSeconds ?? 24 * 3600), `t${++issued}`);
        valid.add(token);
        return new Response(token, { headers: { "Content-Type": "text/plain" } });
      }
      if (request.method !== "GET") return json(null, 405);
      if (!authorization.startsWith("Bearer ") || !valid.has(authorization.slice(7))) return new Response("", { status: 401 });
      const failure = failures.shift();
      if (failure !== undefined) return new Response("", { status: failure });
      return data(url);
    }) as typeof fetch,
  };
  return mock;
}
