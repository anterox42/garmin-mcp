import { describe, expect, it } from "vitest";
import {
  dayRecords,
  extractActivity,
  extractBodyBattery,
  extractDailySummary,
  extractHeartRateProfile,
  extractHrv,
  extractSleep,
  objectList,
  pick,
  pickNonNegative,
} from "../src/garmin/extract.js";

describe("pick", () => {
  it("finds a field by name wherever it is nested, ignoring case", () => {
    expect(pick({ a: { b: { RestingHeartRate: 51 } } }, ["restingHeartRate"])).toBe(51);
    expect(pick({ restingHeartRate: 49, nested: { restingHeartRate: 60 } }, ["restingHeartRate"])).toBe(49);
  });
  it("honours candidate order and dotted paths", () => {
    expect(pick({ steps: 1, totalSteps: 2 }, ["totalSteps", "steps"])).toBe(2);
    expect(pick({ dto: { sleepScores: { overall: { value: 81 }, deep: { value: 3 } } } }, ["sleepScores.overall.value"])).toBe(81);
    expect(pick({ sleepScores: { overall: {} } }, ["sleepScores.overall.value", "sleepScore"])).toBeUndefined();
  });
  it("skips nulls, does not enter arrays, and stops at a sane depth", () => {
    expect(pick({ restingHeartRate: null, x: { restingHeartRate: 52 } }, ["restingHeartRate"])).toBe(52);
    expect(pick({ samples: [{ restingHeartRate: 99 }] }, ["restingHeartRate"])).toBeUndefined();
    expect(pick({ a: { b: { c: { d: { e: { f: { deep: 1 } } } } } } }, ["deep"])).toBeUndefined();
  });
  it("treats Garmin's negative sentinels as missing", () => {
    expect(pickNonNegative({ averageStressLevel: -1 }, ["averageStressLevel"])).toBeNull();
    expect(pickNonNegative({ averageStressLevel: -2 }, ["averageStressLevel"])).toBeNull();
    expect(pickNonNegative({ averageStressLevel: 0 }, ["averageStressLevel"])).toBe(0);
    expect(pickNonNegative({ averageStressLevel: "31" }, ["averageStressLevel"])).toBe(31);
  });
});

describe("dayRecords", () => {
  const rec = { calendarDate: "2026-12-12", x: 1 };
  it("finds the per-day list at the top, under a key, or one level deeper", () => {
    expect(dayRecords([rec])).toEqual([{ date: "2026-12-12", record: rec }]);
    expect(dayRecords({ data: [rec] })).toHaveLength(1);
    expect(dayRecords({ hrvSummaries: [rec], userProfilePk: 1 })).toHaveLength(1);
    expect(dayRecords({ result: { individualStats: [rec] } })).toHaveLength(1);
  });
  it("accepts other date keys and timestamps, and a lone record", () => {
    expect(dayRecords([{ date: "2026-12-12" }])[0]!.date).toBe("2026-12-12");
    expect(dayRecords([{ calendarDate: "2026-12-12T00:00:00.0" }])[0]!.date).toBe("2026-12-12");
    expect(dayRecords({ calendarDate: "2026-12-12", lastNightAvg: 70 })).toHaveLength(1);
  });
  it("ignores junk rather than throwing", () => {
    for (const junk of [null, undefined, "", 42, [], {}, [1, 2], [{ calendarDate: "nope" }], { data: null }]) {
      expect(dayRecords(junk)).toEqual([]);
    }
  });
});

describe("extractors", () => {
  it("read a nested v2-style daily summary", () => {
    expect(
      extractDailySummary({
        calendarDate: "2026-12-12",
        heartRate: { minValue: 44, maxValue: 150, restingValue: 50 },
        movement: { steps: { goal: 8000, value: 9123, distanceInMeters: 7000 }, floorsAscended: { value: 4 } },
        calories: { burnedTotal: 2400 },
        stress: { avgLevel: 28, maxLevel: 91 },
        bodyBattery: { minValue: 17, maxValue: 91, chargedValue: 60, drainedValue: 55, latestValue: 30, featureVersion: "3.0" },
        respiration: { avgValue: 14, maxValue: 20, minValue: 9 },
      }),
    ).toEqual({ rhr_bpm: 50, stress_avg: 28, steps: 9123, body_battery_high: 91, body_battery_low: 17, body_battery_at_wake: null });
  });

  it("read the older flat daily summary, and treat a zero heart rate as missing", () => {
    expect(
      extractDailySummary({
        calendarDate: "2026-12-12",
        restingHeartRate: 0,
        totalSteps: 9123,
        averageStressLevel: -1,
        bodyBatteryHighestValue: 91,
        bodyBatteryLowestValue: 17,
        bodyBatteryAtWakeTime: 88,
      }),
    ).toEqual({ rhr_bpm: null, stress_avg: null, steps: 9123, body_battery_high: 91, body_battery_low: 17, body_battery_at_wake: 88 });
  });

  it("read a flat classic daily summary", () => {
    expect(extractDailySummary({ restingHeartRate: 47, totalSteps: 5000, averageStressLevel: -1 })).toMatchObject({ rhr_bpm: 47, steps: 5000, stress_avg: null });
  });

  it("return nulls, not errors, for an unrecognised or empty record", () => {
    for (const junk of [null, undefined, {}, [], "x", { unrelated: true }]) {
      expect(Object.values(extractDailySummary(junk)).every((v) => v === null)).toBe(true);
      expect(Object.values(extractHrv(junk)).every((v) => v === null)).toBe(true);
      expect(Object.values(extractSleep(junk)).every((v) => v === null)).toBe(true);
      expect(Object.values(extractBodyBattery(junk, "Europe/Madrid")).every((v) => v === null)).toBe(true);
    }
    expect(extractActivity({})).toBeNull();
    expect(extractHeartRateProfile(null)).toEqual({ max_hr_bpm: null, lactate_threshold_hr_bpm: null });
  });

  it("read HRV with Garmin's baseline band", () => {
    expect(
      extractHrv({ calendarDate: "2026-12-12", weeklyAvg: 68, lastNightAvg: 71, lastNight5MinHigh: 96, baseline: { lowUpper: 55, balancedLow: 60, balancedUpper: 80 }, status: "BALANCED" }),
    ).toEqual({ hrv_ms: 71, hrv_weekly_avg_ms: 68, hrv_5min_high_ms: 96, hrv_status: "BALANCED", hrv_baseline_low_ms: 60, hrv_baseline_high_ms: 80 });
  });

  it("read sleep from a summary and from the single-night wrapper", () => {
    const dto = {
      calendarDate: "2026-12-12",
      sleepTimeSeconds: 27_000,
      deepSleepSeconds: 5400,
      lightSleepSeconds: 14_400,
      remSleepSeconds: 7200,
      awakeSleepSeconds: 600,
      sleepStartTimestampGMT: Date.parse("2026-12-11T22:50:00Z"),
      sleepEndTimestampGMT: Date.parse("2026-12-12T06:30:00Z"),
      sleepScores: { overall: { value: 84 } },
    };
    const expected = { sleep_min: 450, sleep_score: 84, deep_min: 90, light_min: 240, rem_min: 120, awake_min: 10, sleep_start: "2026-12-11T22:50:00.000Z", sleep_end: "2026-12-12T06:30:00.000Z" };
    expect(extractSleep(dto)).toMatchObject(expected);
    expect(extractSleep({ dailySleepDTO: dto, restingHeartRate: 49, avgOvernightHrv: 70 })).toMatchObject({ ...expected, sleep_rhr_bpm: 49, sleep_hrv_ms: 70 });
  });

  it("read Body Battery samples in either tuple form and find the morning peak in local time", () => {
    const at = (t: string) => Date.parse(`2026-12-12T${t}:00Z`);
    const expected = { body_battery_high: 95, body_battery_low: 18, body_battery_charged: 60, body_battery_drained: 55, body_battery_morning_peak: 86 };
    const pairs = [[at("00:30"), 40], [at("05:45"), 86], [at("13:00"), 95], [at("21:00"), 18]];
    expect(extractBodyBattery({ date: "2026-12-12", charged: 60, drained: 55, bodyBatteryValuesArray: pairs }, "Europe/Madrid")).toEqual(expected);
    // The four-column form: the status string and the version number are not levels.
    const wide = pairs.map(([ms, level]) => [ms, "MEASURED", level, 2]);
    expect(extractBodyBattery({ date: "2026-12-12", charged: 60, drained: 55, bodyBatteryValuesArray: wide }, "Europe/Madrid")).toEqual(expected);
    // A sample with no level is skipped, not read as its version number.
    const gap = extractBodyBattery({ bodyBatteryValuesArray: [[at("05:00"), "MEASURED", null, 2], [at("06:00"), "MEASURED", 70, 2]] }, "Europe/Madrid");
    expect(gap).toMatchObject({ body_battery_high: 70, body_battery_low: 70 });
    // Columns in another order, as Garmin's own descriptor list says.
    const described = extractBodyBattery(
      {
        bodyBatteryValueDescriptorDTOList: [
          { bodyBatteryValueDescriptorIndex: 1, bodyBatteryValueDescriptorKey: "timestamp" },
          { bodyBatteryValueDescriptorIndex: 0, bodyBatteryValueDescriptorKey: "bodyBatteryLevel" },
        ],
        bodyBatteryValuesArray: [[64, at("06:00")], [31, at("20:00")]],
      },
      "Europe/Madrid",
    );
    expect(described).toMatchObject({ body_battery_high: 64, body_battery_low: 31, body_battery_morning_peak: 64 });
    // 01:30 UTC is 03:30 in Madrid's summer: inside the morning window there, outside it in UTC.
    const summer = extractBodyBattery({ bodyBatteryValuesArray: [[Date.parse("2026-07-01T01:30:00Z"), 77]] }, "Europe/Madrid");
    expect(summer.body_battery_morning_peak).toBe(77);
    expect(extractBodyBattery({ bodyBatteryValuesArray: [[Date.parse("2026-07-01T01:30:00Z"), 77]] }, "UTC").body_battery_morning_peak).toBeNull();
  });

  it("compact an activity with units", () => {
    expect(
      extractActivity({ activityId: 123, activityName: "Morning Run", startTimeLocal: "2026-12-12 07:10:00", activityType: { typeKey: "running" }, duration: 3000.4, distance: 10_012.3, averageHR: 148, maxHR: 171, aerobicTrainingEffect: 3.4567, calories: 640 }),
    ).toMatchObject({ activity_id: 123, name: "Morning Run", type: "running", date: "2026-12-12", duration_min: 50, distance_km: 10.01, avg_hr_bpm: 148, max_hr_bpm: 171, aerobic_training_effect: 3.5, calories_kcal: 640, garmin_training_load: null });
  });

  it("prefer the DEFAULT sport's heart rate zones", () => {
    expect(extractHeartRateProfile([{ sport: "CYCLING", maxHeartRateUsed: 180 }, { sport: "DEFAULT", maxHeartRateUsed: 186, lactateThresholdHeartRateUsed: 168 }])).toEqual({ max_hr_bpm: 186, lactate_threshold_hr_bpm: 168 });
  });

  it("find a list of objects at the top or one level down", () => {
    expect(objectList([{ a: 1 }, 2])).toEqual([{ a: 1 }]);
    expect(objectList({ total: 1, activities: [{ a: 1 }] })).toEqual([{ a: 1 }]);
    expect(objectList(null)).toEqual([]);
  });
});
