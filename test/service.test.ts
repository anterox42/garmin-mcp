import { describe, expect, it } from "vitest";
import { addDays, diffDays, eachDay } from "../src/core/dates.js";
import { GarminError } from "../src/garmin/errors.js";
import { InputError } from "../src/service.js";
import { harness, TODAY } from "./helpers/harness.js";

const YESTERDAY = addDays(TODAY, -1);

/** Every range Garmin was asked for stayed within the limit the mock enforces (it answers 400 otherwise). */
function rangesAsked(requests: string[]) {
  return requests.flatMap((r) => {
    const m = /(\d{4}-\d{2}-\d{2})\D+(\d{4}-\d{2}-\d{2})/.exec(r);
    return m ? [{ request: r, days: diffDays(m[1]!, m[2]!) + 1 }] : [];
  });
}

describe("get_readiness_today", () => {
  it("returns a full, labelled morning check", async () => {
    const { service, mock } = harness();
    const r = await service.getReadinessToday({});
    const today = mock.day(TODAY);

    expect(r.date).toBe(TODAY);
    expect(r.verdict).toBe("green");
    expect(r.data_status).toBe("complete");
    expect(r.baseline_status).toBe("ready");
    expect(r.verdict_inputs.hrv_ms).toMatchObject({ value: today.hrv, baseline_days: 60, flag: "ok" });
    expect(r.verdict_inputs.rhr_bpm.value).toBe(today.rhr);
    expect(r.last_night).toMatchObject({ source: "garmin", sleep_min: today.sleepSeconds! / 60, sleep_score: today.sleepScore });
    expect(r.hrv).toMatchObject({ source: "garmin", garmin_status: "BALANCED", garmin_baseline_low_ms: 60, garmin_baseline_high_ms: 80 });
    expect(r.body_battery.at_wake).toBe(today.bodyBatteryWake);
    expect(r.body_battery.at_wake_is_morning_peak_estimate).toBe(true);
    expect(r.yesterday.date).toBe(YESTERDAY);
    expect(r.yesterday.stress_avg).toBe(mock.day(YESTERDAY).stress);
    expect(r.yesterday.activities).toHaveLength(mock.day(YESTERDAY).activities.length);
    expect(r.summary).toContain("GREEN");
    expect(r.warnings).toEqual([]);
  });

  it("excludes today from its own baseline", async () => {
    // A wildly low HRV today must not drag the mean it is compared with.
    const { service } = harness({ overrides: { [TODAY]: { hrv: 20 } } });
    const r = await service.getReadinessToday({});
    expect(r.verdict).toBe("red");
    expect(r.verdict_inputs.hrv_ms.baseline_days).toBe(60);
    expect(r.verdict_inputs.hrv_ms.baseline_mean).toBeGreaterThan(62);
  });

  it("stays within Garmin's per-call limits and a small number of calls", async () => {
    const { service, mock, client } = harness();
    await service.getReadinessToday({});
    expect(mock.requests.some((r) => r.includes(" 400"))).toBe(false);
    for (const { request, days } of rangesAsked(mock.dataRequests())) {
      const limit = request.includes("dailySleepSummaries") || request.includes("bodyBattery") ? 28 : request.includes("stress") ? 7 : 180;
      expect(days, request).toBeLessThanOrEqual(limit);
    }
    expect(client.requestCount).toBeLessThanOrEqual(12);
  });

  it("answers a second request from the cache, with one token exchange in total", async () => {
    const h = harness();
    const first = await h.service.getReadinessToday({});
    const calls = h.mock.dataRequests().length;
    const again = h.request();
    const second = await again.service.getReadinessToday({});
    expect(second).toEqual(first);
    expect(h.mock.dataRequests()).toHaveLength(calls);
    expect(h.mock.tokenRequests()).toHaveLength(1);
    expect(again.cache.stats.hits).toBeGreaterThan(0);
  });

  it("refetches recent days once the short cache lifetime passes, but not settled history", async () => {
    let nowMs = Date.parse(`${TODAY}T07:41:00Z`);
    const { createGarminMock, MOCK_API_KEY } = await import("./helpers/garmin-mock.js");
    const { encryptedCache, memoryStore } = await import("../src/platform/store.js");
    const { TokenProvider } = await import("../src/garmin/token.js");
    const { GarminClient } = await import("../src/garmin/client.js");
    const { HealthService } = await import("../src/service.js");
    const now = () => nowMs;
    const mock = createGarminMock({ today: TODAY, now });
    const store = memoryStore(now);
    const run = async () => {
      const cache = encryptedCache(store, MOCK_API_KEY);
      const tokens = new TokenProvider({ apiKey: MOCK_API_KEY, store: cache, fetch: mock.fetch, now });
      const service = new HealthService({ client: new GarminClient({ tokens, fetch: mock.fetch, sleep: async () => {} }), tokens, cache, timeZone: "Europe/Madrid", now: () => new Date(nowMs) });
      await service.getReadinessToday({});
    };
    await run();
    const cold = mock.dataRequests().length;
    nowMs += 11 * 60_000;
    await run();
    const warm = mock.dataRequests().length - cold;
    expect(warm).toBeGreaterThan(0);
    expect(warm).toBeLessThan(cold);
    // Nothing older than the newest block of each source was asked for again.
    const refetched = mock.dataRequests().slice(cold);
    expect(refetched.every((r) => r.includes(TODAY) || r.includes(YESTERDAY))).toBe(true);
  });

  it("gives no verdict when last night has not synced", async () => {
    const { service } = harness({ overrides: { [TODAY]: { hrv: null, sleepSeconds: null, sleepScore: null, rhr: null, bodyBatteryWake: null } } });
    const r = await service.getReadinessToday({});
    expect(r.verdict).toBe("unknown");
    expect(r.data_status).toBe("missing");
    expect(r.reasons[0]).toMatch(/sync/i);
    expect(r.last_night.sleep_min).toBeNull();
  });

  it("picks up last night as soon as the watch has synced", async () => {
    const overrides: Record<string, object> = { [TODAY]: { hrv: null, sleepSeconds: null, sleepScore: null, rhr: null, bodyBatteryWake: null } };
    const h = harness({ overrides });
    expect((await h.service.getReadinessToday({})).verdict).toBe("unknown");
    // The watch syncs; three minutes later the owner asks again.
    delete overrides[TODAY];
    h.advance(3 * 60_000);
    const after = await h.request().service.getReadinessToday({});
    expect(after.verdict).not.toBe("unknown");
    expect(after.last_night.sleep_min).not.toBeNull();
  });

  it("looks again soon when today's record exists but its figure has not arrived", async () => {
    // Steps already made a summary record for today; resting HR arrives with the morning sync.
    const overrides: Record<string, object> = { [TODAY]: { rhr: null } };
    const h = harness({ overrides });
    const before = await h.service.getDailyMetrics({ start_date: TODAY, end_date: TODAY });
    expect(before.days[0]).toMatchObject({ rhr_bpm: null });
    expect(before.days[0]!.steps).not.toBeNull();
    delete overrides[TODAY];
    h.advance(3 * 60_000);
    const after = await h.request().service.getDailyMetrics({ start_date: TODAY, end_date: TODAY });
    expect(after.days[0]!.rhr_bpm).toBe(h.mock.day(TODAY).rhr);
  });

  it("still gives a full verdict when the Body Battery report is rate limited, and says what is missing", async () => {
    const h = harness();
    const fetch: typeof globalThis.fetch = async (input, init) =>
      new URL(new Request(input as RequestInfo, init).url).pathname.includes("bodyBattery") ? new Response("", { status: 429 }) : h.mock.fetch(input, init);
    const { HealthService } = await import("../src/service.js");
    const { GarminClient } = await import("../src/garmin/client.js");
    const make = () => new HealthService({ client: new GarminClient({ tokens: h.tokens, fetch, sleep: async () => {} }), tokens: h.tokens, cache: h.cache, timeZone: "Europe/Madrid", now: () => new Date(`${TODAY}T07:41:00Z`) });
    const r = await make().getReadinessToday({});
    expect(r.verdict).toBe("green");
    expect(r.body_battery.at_wake).toBeNull();
    // Last night's detail and yesterday's activities were read before the call that failed.
    expect(h.mock.dataRequests().some((q) => q.includes("dailySleep?"))).toBe(true);
    expect(r.yesterday.activities).not.toBeNull();
    expect(r.warnings.join(" ")).toMatch(/Body Battery could not be read.*rate limiting/);
    // The health check does not work around it: a failing endpoint is what it is for.
    const health = await make().healthCheck();
    expect(health.ok).toBe(false);
    expect(health.error).toMatch(/rate limiting/);
  });

  it("says the baseline is still building for a new account", async () => {
    const { service } = harness({ firstDay: addDays(TODAY, -10), overrides: { [TODAY]: { hrv: 20 } } });
    const r = await service.getReadinessToday({});
    expect(r.baseline_status).toBe("building");
    expect(r.verdict).toBe("green");
    expect(r.verdict_inputs.hrv_ms).toMatchObject({ value: 20, z_score: null, baseline_days: 10, flag: "unknown" });
    expect(r.reasons.join(" ")).toMatch(/Baseline still building/);
  });

  it("falls back to the Body Battery endpoint when the summary has none", async () => {
    const { service, mock } = harness({ sparseSummary: true });
    const r = await service.getReadinessToday({});
    expect(mock.dataRequests().some((q) => q.includes("bodyBattery"))).toBe(true);
    expect(r.body_battery.at_wake).toBe(mock.day(TODAY).bodyBatteryWake);
    expect(r.body_battery.at_wake_is_morning_peak_estimate).toBe(true);
  });

  it("does not fetch Body Battery separately when the summary has a level at wake", async () => {
    const { service, mock } = harness({ legacySummary: true });
    await service.getReadinessToday({});
    expect(mock.dataRequests().some((q) => q.includes("bodyBattery"))).toBe(false);
  });

  it("can assess a past day, and rejects bad or future dates", async () => {
    const { service } = harness();
    const past = await service.getReadinessToday({ date: addDays(TODAY, -30) });
    expect(past.date).toBe(addDays(TODAY, -30));
    await expect(service.getReadinessToday({ date: addDays(TODAY, 1) })).rejects.toBeInstanceOf(InputError);
    await expect(service.getReadinessToday({ date: "2026-02-30" })).rejects.toBeInstanceOf(InputError);
  });

  it("still answers if yesterday's activities cannot be read", async () => {
    const h = harness();
    const original = h.mock.fetch;
    const flaky: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      return url.includes("activitylist-service") ? new Response("", { status: 404 }) : original(input, init);
    };
    const { GarminClient } = await import("../src/garmin/client.js");
    const { HealthService } = await import("../src/service.js");
    const service = new HealthService({ client: new GarminClient({ tokens: h.tokens, fetch: flaky, sleep: async () => {} }), tokens: h.tokens, cache: h.cache, timeZone: "Europe/Madrid", now: () => new Date(`${TODAY}T07:41:00Z`) });
    const r = await service.getReadinessToday({});
    expect(r.verdict).toBe("green");
    expect(r.yesterday.activities).toBeNull();
  });

  it("warns as the Garmin key nears expiry", async () => {
    expect((await harness({ keyExpires: addDays(TODAY, 15) }).service.getReadinessToday({})).warnings).toEqual([]);
    expect((await harness({ keyExpires: addDays(TODAY, 14) }).service.getReadinessToday({})).warnings[0]).toMatch(/expires in 14 day/);
    expect((await harness({ keyExpires: addDays(TODAY, -1) }).service.getReadinessToday({})).warnings[0]).toMatch(/was due to expire/);
    expect((await harness({ keyExpires: "soon" }).service.getReadinessToday({})).warnings).toEqual([]);
  });

  it("surfaces an expired key as a clear Garmin error", async () => {
    const h = harness({ apiKey: "a-different-key" });
    await expect(h.service.getReadinessToday({})).rejects.toMatchObject({ kind: "key_invalid" });
    await expect(h.service.getReadinessToday({})).rejects.toBeInstanceOf(GarminError);
  });
});

describe("range tools", () => {
  it("get_daily_metrics returns one row per day, chunking long ranges", async () => {
    const { service, mock } = harness({ legacySummary: true });
    const r = await service.getDailyMetrics({ start_date: addDays(TODAY, -89), end_date: TODAY });
    expect(r.days).toHaveLength(90);
    expect(r.days[0]!.date).toBe(addDays(TODAY, -89));
    expect(r.days.at(-1)).toMatchObject({ date: TODAY, rhr_bpm: mock.day(TODAY).rhr, steps: mock.day(TODAY).steps });
    expect(mock.requests.some((q) => q.includes("bodyBattery") || q.includes("stats/stress"))).toBe(false);
  });

  it("clamps an end date in the future to today and enforces the day limit", async () => {
    const { service } = harness();
    const r = await service.getDailyMetrics({ start_date: addDays(TODAY, -2), end_date: addDays(TODAY, 5) });
    expect(r.end_date).toBe(TODAY);
    expect(r.days).toHaveLength(3);
    await expect(service.getDailyMetrics({ start_date: addDays(TODAY, -90), end_date: TODAY })).rejects.toThrow(/at most 90/);
    await expect(service.getDailyMetrics({ start_date: TODAY, end_date: YESTERDAY })).rejects.toThrow(/before/);
    await expect(service.getDailyMetrics({ start_date: addDays(TODAY, 1), end_date: addDays(TODAY, 2) })).rejects.toThrow(/future/);
    await expect(service.getDailyMetrics({ start_date: "yesterday", end_date: TODAY })).rejects.toBeInstanceOf(InputError);
  });

  it("uses the 7-day stress endpoint only for short ranges with no stress in the summary", async () => {
    const short = harness({ sparseSummary: true });
    const r = await short.service.getDailyMetrics({ start_date: addDays(TODAY, -9), end_date: TODAY });
    expect(r.days.at(-1)!.stress_avg).toBe(short.mock.day(TODAY).stress);
    expect(rangesAsked(short.mock.dataRequests().filter((q) => q.includes("stats/stress"))).every((q) => q.days <= 7)).toBe(true);

    const long = harness({ sparseSummary: true });
    await long.service.getDailyMetrics({ start_date: addDays(TODAY, -60), end_date: TODAY });
    expect(long.mock.dataRequests().some((q) => q.includes("stats/stress"))).toBe(false);
  });

  it("get_sleep and get_hrv return nights in date order and skip nights without data", async () => {
    const { service } = harness({ overrides: { [YESTERDAY]: { sleepSeconds: null, hrv: null } } });
    const sleep = await service.getSleep({ start_date: addDays(TODAY, -40), end_date: TODAY });
    expect(sleep.nights).toHaveLength(40);
    expect(sleep.nights.map((n) => n.date)).toEqual([...sleep.nights.map((n) => n.date)].sort());
    expect(sleep.nights.some((n) => n.date === YESTERDAY)).toBe(false);
    const hrv = await service.getHrv({ start_date: addDays(TODAY, -179), end_date: TODAY });
    expect(hrv.nights).toHaveLength(179);
    expect(hrv.nights.at(-1)).toMatchObject({ date: TODAY, hrv_status: "BALANCED" });
  });

  it("never prints a 60-minute remainder for an average", async () => {
    const overrides = Object.fromEntries(eachDay(addDays(TODAY, -1), TODAY).map((d, i) => [d, { sleepSeconds: (419 + i) * 60 }]));
    const r = await harness({ overrides }).service.getSleep({ start_date: addDays(TODAY, -1), end_date: TODAY });
    expect(r.summary).toMatch(/average 7 h 00 min/);
  });

  it("get_daily_metrics says when Body Battery at wake is an estimate", async () => {
    const r = await harness().service.getDailyMetrics({ start_date: YESTERDAY, end_date: TODAY });
    expect(r.days.at(-1)).toMatchObject({ body_battery_wake: harness().mock.day(TODAY).bodyBatteryWake, body_battery_wake_estimated: true, body_battery_high: harness().mock.day(TODAY).bodyBatteryWake });
    expect(r.note).toMatch(/morning peak/);
  });

  it("get_sleep_trend compares the recent window with the 60 days before it", async () => {
    const recent = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [addDays(TODAY, -i), { sleepSeconds: 5 * 3600 }]));
    const { service } = harness({ overrides: recent });
    const r = await service.getSleepTrend({});
    expect(r.recent).toMatchObject({ start_date: addDays(TODAY, -13), end_date: TODAY, days: 14 });
    expect(r.baseline.end_date).toBe(addDays(TODAY, -14));
    expect(r.trend.sleep_min).toMatchObject({ recent_avg: 300, recent_nights: 14, baseline_nights: 60 });
    expect(r.trend.sleep_min.delta_pct).toBeLessThan(-25);
    await expect(service.getSleepTrend({ days: 2 })).rejects.toBeInstanceOf(InputError);
    await expect(service.getSleepTrend({ days: 61 })).rejects.toBeInstanceOf(InputError);
  });
});

describe("activities and load", () => {
  it("pages through activities up to the limit and reports truncation", async () => {
    const { service, mock } = harness();
    const all = await service.getActivities({ start_date: addDays(TODAY, -365), end_date: TODAY, limit: 200 });
    expect(all.activities.length).toBeGreaterThan(100);
    expect(all.truncated).toBe(false);
    expect(mock.dataRequests().filter((q) => q.includes("activitylist")).length).toBe(Math.floor(all.activities.length / 50) + 1);
    expect(all.activities[0]!.date! >= all.activities.at(-1)!.date!).toBe(true);

    const few = await harness().service.getActivities({ start_date: addDays(TODAY, -365), end_date: TODAY, limit: 5 });
    expect(few.activities).toHaveLength(5);
    expect(few.truncated).toBe(true);
    expect(few.summary).toMatch(/limit of 5/);
  });

  it("filters by type and validates input", async () => {
    const { service } = harness();
    const runs = await service.getActivities({ start_date: addDays(TODAY, -60), end_date: TODAY, activity_type: "running" });
    expect(runs.activities.length).toBeGreaterThan(0);
    expect(runs.activities.every((a) => a.type === "running")).toBe(true);
    await expect(service.getActivities({ start_date: addDays(TODAY, -5), end_date: TODAY, limit: 0 })).rejects.toBeInstanceOf(InputError);
    await expect(service.getActivities({ start_date: addDays(TODAY, -400), end_date: TODAY })).rejects.toThrow(/at most 366/);
  });

  it("get_activity accepts only a plain positive id", async () => {
    const { service, mock } = harness();
    await expect(service.getActivity({ activity_id: 202612120 })).resolves.toMatchObject({ source: "garmin", activity: { activityId: 202612120 } });
    for (const bad of ["../userprofile-service/userprofile/settings", "12/workouts", "0", "-5", "1e5", ""]) {
      await expect(service.getActivity({ activity_id: bad })).rejects.toBeInstanceOf(InputError);
    }
    expect(mock.dataRequests()).toHaveLength(1);
  });

  it("get_training_load estimates TRIMP and the acute:chronic ratio", async () => {
    const { service } = harness();
    const r = await service.getTrainingLoad({});
    expect(r.daily).toHaveLength(28);
    expect(r.daily.at(-1)!.date).toBe(TODAY);
    expect(r.inputs).toMatchObject({ max_hr_bpm: 186, max_hr_source: "garmin_heart_rate_zones", coefficients: "male", activities_without_heart_rate: 0 });
    expect(r.inputs.resting_hr_bpm).toBeGreaterThan(45);
    expect(r.acute_chronic.ratio).toBeGreaterThan(0);
    expect(r.note).toMatch(/estimate, not Garmin/);
    const total = r.daily.reduce((a, d) => a + d.trimp, 0);
    expect(total).toBeCloseTo(r.activities.reduce((a, x) => a + (x.trimp ?? 0), 0), 0);
  });

  it("does not call a list truncated when it holds exactly the limit", async () => {
    const two = [0, 1].map(() => ({ type: "running", minutes: 30, avgHr: 140, maxHr: 170 }));
    const overrides = Object.fromEntries(eachDay(addDays(TODAY, -4), TODAY).map((d) => [d, { activities: two }]));
    const exact = await harness({ overrides }).service.getActivities({ start_date: addDays(TODAY, -4), end_date: TODAY, limit: 10 });
    expect(exact.activities).toHaveLength(10);
    expect(exact.truncated).toBe(false);
    const short = await harness({ overrides }).service.getActivities({ start_date: addDays(TODAY, -4), end_date: TODAY, limit: 9 });
    expect(short.truncated).toBe(true);
  });

  it("keeps the activities it read when it cannot learn whether there are more", async () => {
    const two = [0, 1].map(() => ({ type: "running", minutes: 30, avgHr: 140, maxHr: 170 }));
    const overrides = Object.fromEntries(eachDay(addDays(TODAY, -4), TODAY).map((d) => [d, { activities: two }]));
    const h = harness({ overrides });
    const fetch: typeof globalThis.fetch = async (input, init) =>
      new URL(new Request(input as RequestInfo, init).url).searchParams.get("limit") === "1" ? new Response("", { status: 429 }) : h.mock.fetch(input, init);
    const { HealthService } = await import("../src/service.js");
    const { GarminClient } = await import("../src/garmin/client.js");
    const service = new HealthService({ client: new GarminClient({ tokens: h.tokens, fetch, sleep: async () => {} }), tokens: h.tokens, cache: h.cache, timeZone: "Europe/Madrid", now: () => new Date(`${TODAY}T07:41:00Z`) });
    const r = await service.getActivities({ start_date: addDays(TODAY, -4), end_date: TODAY, limit: 10 });
    expect(r.activities).toHaveLength(10);
    expect(r.truncated).toBe(true);
  });

  it("gives no load ratio when the activity list was cut short", async () => {
    const many = Array.from({ length: 8 }, () => ({ type: "running", minutes: 30, avgHr: 140, maxHr: 170 }));
    const overrides = Object.fromEntries(eachDay(addDays(TODAY, -27), TODAY).map((d) => [d, { activities: many }]));
    const r = await harness({ overrides }).service.getTrainingLoad({});
    expect(r.inputs.activity_list_truncated).toBe(true);
    expect(r.acute_chronic).toMatchObject({ ratio: null, band: "unknown", chronic_daily_avg: null });
    expect(r.acute_chronic.acute_daily_avg).toBeNull();
    expect(r.summary).toMatch(/no ratio is given/);
  });

  it("counts activities without heart rate as zero load and says so", async () => {
    const { service } = harness({ overrides: { [YESTERDAY]: { activities: [{ type: "strength_training", minutes: 45, avgHr: null, maxHr: null }] } } });
    const r = await service.getTrainingLoad({ days: 7 });
    expect(r.daily).toHaveLength(7);
    expect(r.inputs.activities_without_heart_rate).toBe(1);
    expect(r.daily.find((d) => d.date === YESTERDAY)!.trimp).toBe(0);
  });
});

describe("get_baselines and health_check", () => {
  it("get_baselines covers the 60 days before today", async () => {
    const { service } = harness();
    const r = await service.getBaselines();
    expect(r).toMatchObject({ start_date: addDays(TODAY, -60), end_date: YESTERDAY, window_days: 60 });
    expect(r.baselines.hrv_ms).toMatchObject({ days: 60 });
    expect(r.baselines.hrv_ms!.mean).toBeGreaterThan(62);
    expect(r.baselines.hrv_ms!.sd).toBeGreaterThan(0);
    expect(r.summary).toMatch(/ready for every metric/);
  });

  it("health_check reports a working chain without secrets", async () => {
    const h = harness({ keyExpires: addDays(TODAY, 300) });
    const r = await h.service.healthCheck();
    expect(r).toMatchObject({ ok: true, garmin_key_exchange_ok: true, last_data_date: TODAY, garmin_key_days_left: 300, error: null });
    expect(r.garmin_token_hours_left).toBeCloseTo(24, 0);
    expect(Object.values(r.metrics_found_last_7_days!).every(Boolean)).toBe(true);
    const text = JSON.stringify(r);
    expect(text).not.toContain((await h.tokens.token()).accessToken);
    expect(text).not.toMatch(/eyJ|test-personal-api-key/);
  });

  it("health_check exchanges the key and calls Garmin for real, even with everything cached", async () => {
    const h = harness();
    await h.service.healthCheck();
    const [tokens, data] = [h.mock.tokenRequests().length, h.mock.dataRequests().length];
    const again = await h.request().service.healthCheck();
    expect(again.ok).toBe(true);
    expect(h.mock.tokenRequests()).toHaveLength(tokens + 1);
    expect(h.mock.dataRequests()).toHaveLength(data + 1);
    expect(again.garmin_calls_this_request).toBe(2);
  });

  it("health_check shows only messages this server wrote", async () => {
    const h = harness();
    const { HealthService } = await import("../src/service.js");
    const broken = { get: async () => { throw new RangeError("secret-internal-detail"); }, put: async () => {}, stats: h.cache.stats } as unknown as typeof h.cache;
    const service = new HealthService({ client: h.client, tokens: h.tokens, cache: broken, timeZone: "Europe/Madrid", now: () => new Date(`${TODAY}T07:41:00Z`) });
    const r = await service.healthCheck();
    expect(r.ok).toBe(false);
    expect(r.error).toBe("Unexpected internal error (RangeError).");
    expect(JSON.stringify(r)).not.toContain("secret-internal-detail");
  });

  it("health_check shows which metrics have gone missing", async () => {
    const h = harness({ sparseSummary: true });
    const r = await h.service.healthCheck();
    expect(r.ok).toBe(true);
    // The Body Battery fallback fills its fields; stress comes from the 7-day endpoint.
    expect(r.metrics_found_last_7_days).toMatchObject({ rhr_bpm: true, hrv_ms: true, body_battery_wake: true, stress_avg: true });
  });

  it("health_check reports a dead key instead of throwing", async () => {
    const r = await harness({ apiKey: "a-different-key" }).service.healthCheck();
    expect(r.ok).toBe(false);
    expect(r.garmin_key_exchange_ok).toBe(false);
    expect(r.summary).toMatch(/Not healthy/);
    expect(r.error).toMatch(/Personal API key/);
  });

  it("health_check notices when the watch has not synced for a week", async () => {
    const blank = { hrv: null, sleepSeconds: null, sleepScore: null, rhr: null, stress: null, steps: null, bodyBatteryWake: null, activities: [] };
    const overrides = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [addDays(TODAY, -i), blank]));
    const r = await harness({ overrides }).service.healthCheck();
    expect(r.ok).toBe(false);
    expect(r.last_data_date).toBeNull();
    expect(r.summary).toMatch(/watch synced/);
  });
});
