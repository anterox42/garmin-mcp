import { describe, expect, it } from "vitest";
import { acuteChronicRatio, banisterTrimp } from "../src/core/load.js";
import { summarize, zScore } from "../src/core/stats.js";

describe("summarize", () => {
  it("ignores missing days and uses the sample standard deviation", () => {
    const s = summarize([2, 4, null, 4, undefined, 4, 5, 5, 7, 9])!;
    expect(s.n).toBe(8);
    expect(s.mean).toBe(5);
    expect(s.sd).toBeCloseTo(2.138, 3);
  });

  it("returns null with no data and a zero spread for one value", () => {
    expect(summarize([null, undefined])).toBeNull();
    expect(summarize([NaN, Infinity])).toBeNull();
    expect(summarize([7])).toEqual({ n: 1, mean: 7, sd: 0 });
  });
});

describe("zScore", () => {
  it("is null when there is no spread to measure against", () => {
    expect(zScore(5, { n: 1, mean: 5, sd: 0 })).toBeNull();
    expect(zScore(5, { n: 10, mean: 5, sd: 0 })).toBeNull();
    expect(zScore(8, { n: 10, mean: 5, sd: 2 })).toBe(1.5);
  });
});

describe("banisterTrimp", () => {
  it("matches the formula", () => {
    // 60 min at 150 bpm, rest 50, max 190: reserve 0.714; 60 * 0.714 * 0.64 * e^(1.92 * 0.714)
    expect(banisterTrimp(60, 150, 50, 190)).toBeCloseTo(108.1, 0);
    expect(banisterTrimp(60, 150, 50, 190, "female")).toBeCloseTo(121.5, 0);
  });

  it("is null when it cannot be meaningful, and clamps the reserve", () => {
    expect(banisterTrimp(60, null, 50, 190)).toBeNull();
    expect(banisterTrimp(60, 150, 50, null)).toBeNull();
    expect(banisterTrimp(60, 150, 190, 190)).toBeNull();
    expect(banisterTrimp(0, 150, 50, 190)).toBeNull();
    expect(banisterTrimp(60, 40, 50, 190)).toBe(0);
    expect(banisterTrimp(60, 250, 50, 190)).toBe(banisterTrimp(60, 190, 50, 190));
  });
});

describe("acuteChronicRatio", () => {
  it("compares the 7-day daily average with the 28-day one", () => {
    const steady = acuteChronicRatio(Array(28).fill(50));
    expect(steady).toMatchObject({ ratio: 1, band: "steady" });
    const spike = acuteChronicRatio([...Array(21).fill(20), ...Array(7).fill(100)]);
    expect(spike.ratio).toBe(2.5);
    expect(spike.band).toBe("very_high");
    expect(acuteChronicRatio([...Array(21).fill(60), ...Array(7).fill(10)]).band).toBe("low");
  });

  it("has no ratio without a full chronic window or any load", () => {
    expect(acuteChronicRatio(Array(10).fill(50)).ratio).toBeNull();
    expect(acuteChronicRatio(Array(28).fill(0))).toMatchObject({ ratio: null, band: "unknown" });
  });
});
