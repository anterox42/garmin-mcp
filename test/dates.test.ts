import { describe, expect, it } from "vitest";
import { addDays, alignedBlocks, diffDays, eachDay, isIsoDate, todayInZone } from "../src/core/dates.js";

describe("isIsoDate", () => {
  it("accepts real dates only", () => {
    expect(isIsoDate("2026-12-13")).toBe(true);
    expect(isIsoDate("2024-02-29")).toBe(true);
    expect(isIsoDate("2026-02-29")).toBe(false);
    expect(isIsoDate("2026-13-01")).toBe(false);
    expect(isIsoDate("2026-1-1")).toBe(false);
    expect(isIsoDate("2026-12-13T00:00:00Z")).toBe(false);
    expect(isIsoDate(20261213)).toBe(false);
  });
});

describe("date arithmetic", () => {
  it("crosses months, years and DST changes without drifting", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    // Europe/Madrid changes clocks on 2026-03-29 and 2026-10-25.
    expect(addDays("2026-03-28", 2)).toBe("2026-03-30");
    expect(diffDays("2026-10-24", "2026-10-26")).toBe(2);
    expect(eachDay("2026-10-24", "2026-10-26")).toEqual(["2026-10-24", "2026-10-25", "2026-10-26"]);
  });
});

describe("todayInZone", () => {
  it("uses the owner's wall clock, not UTC", () => {
    // 23:30 UTC is already the next day in Madrid (UTC+1 in winter).
    expect(todayInZone("Europe/Madrid", new Date("2026-12-13T23:30:00Z"))).toBe("2026-12-14");
    expect(todayInZone("Europe/Madrid", new Date("2026-12-13T22:59:00Z"))).toBe("2026-12-13");
    // Summer time: UTC+2.
    expect(todayInZone("Europe/Madrid", new Date("2026-07-01T22:30:00Z"))).toBe("2026-07-02");
    expect(todayInZone("America/Los_Angeles", new Date("2026-12-13T05:00:00Z"))).toBe("2026-12-12");
  });
});

describe("alignedBlocks", () => {
  it("covers the range with blocks no longer than the limit", () => {
    const blocks = alignedBlocks("2026-10-14", "2026-12-13", 28, "2026-12-13");
    for (const b of blocks) expect(diffDays(b.start, b.end) + 1).toBeLessThanOrEqual(28);
    expect(blocks[0]!.start <= "2026-10-14").toBe(true);
    expect(blocks.at(-1)!.end).toBe("2026-12-13");
    for (let i = 1; i < blocks.length; i++) expect(blocks[i]!.start).toBe(addDays(blocks[i - 1]!.end, 1));
  });

  it("produces the same blocks for the same days whatever range is asked for", () => {
    const today = "2026-12-13";
    const wide = alignedBlocks("2026-10-14", today, 28, today);
    const narrow = alignedBlocks("2026-11-20", "2026-12-01", 28, today);
    for (const b of narrow) expect(wide).toContainEqual(b);
  });

  it("only the newest block changes from one day to the next", () => {
    const a = alignedBlocks("2026-10-14", "2026-12-13", 28, "2026-12-13");
    const b = alignedBlocks("2026-10-15", "2026-12-14", 28, "2026-12-14");
    expect(b.slice(0, -1)).toEqual(a.slice(0, -1));
  });

  it("never asks for a day after the clamp", () => {
    const blocks = alignedBlocks("2026-12-01", "2026-12-05", 28, "2026-12-13");
    expect(blocks.every((b) => b.end <= "2026-12-13")).toBe(true);
  });

  it("rejects nonsense", () => {
    expect(() => alignedBlocks("2026-12-02", "2026-12-01", 7)).toThrow();
    expect(() => alignedBlocks("2026-12-01", "2026-12-02", 0)).toThrow();
  });
});
