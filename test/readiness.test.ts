import { describe, expect, it } from "vitest";
import { assessReadiness, hoursAndMinutes, READINESS_RULES, type ReadinessInput } from "../src/core/readiness.js";
import type { Summary } from "../src/core/stats.js";

const base = (mean: number, sd: number, n = 40): Summary => ({ n, mean, sd });

const input = (over: Partial<ReadinessInput> = {}): ReadinessInput => ({
  hrv_ms: 70,
  rhr_bpm: 50,
  sleep_min: 450,
  sleep_score: 80,
  baselines: { hrv_ms: base(70, 8), rhr_bpm: base(50, 2), sleep_min: base(440, 40), sleep_score: base(78, 8) },
  ...over,
});

describe("assessReadiness", () => {
  it("is green when everything is in range", () => {
    const r = assessReadiness(input());
    expect(r.verdict).toBe("green");
    expect(r.data_status).toBe("complete");
    expect(r.metrics.hrv_ms).toMatchObject({ value: 70, baseline_mean: 70, baseline_sd: 8, z_score: 0, flag: "ok" });
  });

  it("flags HRV at z < -1 (amber) and z < -1.5 (red), not at the boundary", () => {
    expect(assessReadiness(input({ hrv_ms: 62 })).verdict).toBe("green"); // z = -1 exactly
    const amber = assessReadiness(input({ hrv_ms: 61 }));
    expect(amber.verdict).toBe("amber");
    expect(amber.metrics.hrv_ms.flag).toBe("watch");
    expect(assessReadiness(input({ hrv_ms: 58 })).verdict).toBe("amber"); // z = -1.5 exactly
    const red = assessReadiness(input({ hrv_ms: 57 }));
    expect(red.verdict).toBe("red");
    expect(red.metrics.hrv_ms.flag).toBe("alert");
  });

  it("flags resting HR more than 5 bpm (amber) or 8 bpm (red) above the mean", () => {
    expect(assessReadiness(input({ rhr_bpm: 55 })).verdict).toBe("green");
    expect(assessReadiness(input({ rhr_bpm: 56 })).verdict).toBe("amber");
    expect(assessReadiness(input({ rhr_bpm: 58 })).verdict).toBe("amber");
    expect(assessReadiness(input({ rhr_bpm: 59 })).verdict).toBe("red");
    // A low resting HR is never a problem.
    expect(assessReadiness(input({ rhr_bpm: 40 })).verdict).toBe("green");
  });

  it("treats short sleep and a low score as one amber between them", () => {
    expect(assessReadiness(input({ sleep_min: 359 })).verdict).toBe("amber");
    expect(assessReadiness(input({ sleep_min: 360 })).verdict).toBe("green");
    expect(assessReadiness(input({ sleep_score: 59 })).verdict).toBe("amber");
    expect(assessReadiness(input({ sleep_score: 60 })).verdict).toBe("green");
    expect(assessReadiness(input({ sleep_min: 300, sleep_score: 40 })).verdict).toBe("amber");
  });

  it("turns two ambers into red", () => {
    const r = assessReadiness(input({ hrv_ms: 61, sleep_min: 300 }));
    expect(r.verdict).toBe("red");
    expect(r.reasons).toHaveLength(2);
  });

  it("gives no verdict when there is no overnight data, even with a resting HR", () => {
    const r = assessReadiness(input({ hrv_ms: null, sleep_min: null, sleep_score: null }));
    expect(r.verdict).toBe("unknown");
    expect(r.data_status).toBe("missing");
    expect(r.reasons[0]).toMatch(/sync/i);
  });

  it("uses what it has when data is partial, and says what is missing", () => {
    const r = assessReadiness(input({ hrv_ms: null }));
    expect(r.verdict).toBe("green");
    expect(r.data_status).toBe("partial");
    expect(r.metrics.hrv_ms.flag).toBe("unknown");
    expect(r.reasons.join(" ")).toMatch(/Missing for this night: HRV/);
  });

  it("does not judge HRV or resting HR on a baseline shorter than the minimum", () => {
    const short = READINESS_RULES.MIN_BASELINE_DAYS - 1;
    const r = assessReadiness(
      input({ hrv_ms: 30, rhr_bpm: 70, baselines: { hrv_ms: base(70, 8, short), rhr_bpm: base(50, 2, short), sleep_min: null, sleep_score: null } }),
    );
    expect(r.verdict).toBe("green");
    expect(r.baseline_status).toBe("building");
    expect(r.metrics.hrv_ms).toMatchObject({ z_score: null, baseline_mean: null, baseline_days: short, flag: "unknown" });
    expect(r.reasons.join(" ")).toMatch(/Baseline still building/);
    // Sleep rules are absolute, so they still apply.
    expect(assessReadiness(input({ sleep_min: 200, baselines: { hrv_ms: null, rhr_bpm: null, sleep_min: null, sleep_score: null } })).verdict).toBe("amber");
  });

  it("never returns more than four reasons", () => {
    const r = assessReadiness(input({ hrv_ms: 40, rhr_bpm: 65, sleep_min: 200, sleep_score: null }));
    expect(r.verdict).toBe("red");
    expect(r.reasons.length).toBeLessThanOrEqual(4);
  });

  it("applies thresholds to the unrounded values", () => {
    const base = (mean: number, sd: number) => ({ mean, sd, n: 40 });
    const baselines = { hrv_ms: base(70, 10), rhr_bpm: base(49.96, 2), sleep_min: null, sleep_score: null };
    // z = -1.504: rounds to -1.5 for display, but is past the red line.
    const hrv = assessReadiness({ hrv_ms: 54.96, rhr_bpm: 50, sleep_min: 450, sleep_score: 80, baselines });
    expect(hrv.metrics.hrv_ms).toMatchObject({ z_score: -1.5, flag: "alert" });
    expect(hrv.verdict).toBe("red");
    // 5.04 above a mean shown as 50.0: amber, not ok.
    const rhr = assessReadiness({ hrv_ms: 70, rhr_bpm: 55, sleep_min: 450, sleep_score: 80, baselines });
    expect(rhr.metrics.rhr_bpm.flag).toBe("watch");
    expect(rhr.verdict).toBe("amber");
  });

  it("is never green when nothing was compared with a threshold", () => {
    const none = { hrv_ms: null, rhr_bpm: null, sleep_min: null, sleep_score: null };
    const r = assessReadiness({ hrv_ms: 40, rhr_bpm: 50, sleep_min: null, sleep_score: null, baselines: none });
    expect(r.verdict).toBe("unknown");
    expect(r.reasons.join(" ")).toMatch(/Nothing could be judged/);
    expect(r.reasons.join(" ")).not.toMatch(/within range|adequate/);
  });

  it("names only what it judged, and only the baselines that are really short", () => {
    const base = (n: number) => ({ mean: 60, sd: 6, n });
    const r = assessReadiness({
      hrv_ms: 40,
      rhr_bpm: 50,
      sleep_min: 450,
      sleep_score: 80,
      baselines: { hrv_ms: base(30), rhr_bpm: base(5), sleep_min: null, sleep_score: null },
    });
    expect(r.verdict).toBe("red");
    const text = r.reasons.join(" ");
    expect(text).toMatch(/Baseline still building for resting HR \(5 days\)/);
    expect(text).not.toMatch(/building for HRV/);

    const green = assessReadiness({ hrv_ms: 61, rhr_bpm: 50, sleep_min: 450, sleep_score: 80, baselines: { hrv_ms: base(30), rhr_bpm: base(5), sleep_min: null, sleep_score: null } });
    expect(green.verdict).toBe("green");
    expect(green.reasons[0]).toBe("HRV and sleep are within range.");
  });

  it("formats a fractional duration without a 60-minute remainder", () => {
    expect(hoursAndMinutes(419.5)).toBe("7 h 00 min");
    expect(hoursAndMinutes(359.4)).toBe("5 h 59 min");
  });
});
