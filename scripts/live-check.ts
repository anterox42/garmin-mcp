/**
 * Live check against the real Garmin API, run on your own machine.
 *
 *   pnpm live-check            readiness summary for today + which metrics were found
 *   pnpm live-check --shapes   also print the *shape* of each Garmin payload (keys and types only)
 *
 * The key is read from GARMIN_API_KEY or from .dev.vars. Nothing is written to disk, and no key,
 * token or raw payload is printed. `--shapes` prints field names and value types, never values.
 */
import { readFileSync } from "node:fs";
import { addDays, todayInZone } from "../src/core/dates.js";
import { GarminClient } from "../src/garmin/client.js";
import { GarminError } from "../src/garmin/errors.js";
import { TokenProvider } from "../src/garmin/token.js";
import { encryptedCache, memoryStore } from "../src/platform/store.js";
import { HealthService } from "../src/service.js";

function readKey(): string {
  if (process.env.GARMIN_API_KEY?.trim()) return process.env.GARMIN_API_KEY.trim();
  try {
    const line = readFileSync(".dev.vars", "utf8").split("\n").find((l) => l.trim().startsWith("GARMIN_API_KEY="));
    const value = line?.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");
    if (value) return value;
  } catch {
    // no .dev.vars
  }
  console.error("No key found. Put GARMIN_API_KEY=... in .dev.vars (git-ignored), then run this again.");
  process.exit(2);
}

/** Field names and value types, to any depth; arrays are described by their first element. */
function shape(value: unknown, depth = 0): unknown {
  if (value === null) return "null";
  if (Array.isArray(value)) return value.length === 0 ? "[] (empty)" : [`${value.length} x`, depth > 5 ? "..." : shape(value[0], depth + 1)];
  if (typeof value === "object") {
    if (depth > 5) return "{...}";
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, shape(v, depth + 1)]));
  }
  return typeof value;
}

const timeZone = process.env.TIMEZONE || "Europe/Madrid";
const cache = encryptedCache(memoryStore(), "live-check");
const tokens = new TokenProvider({ apiKey: readKey(), store: cache });
const client = new GarminClient({ tokens });
const service = new HealthService({ client, tokens, cache, timeZone });

try {
  const health = await service.healthCheck();
  console.log(`\nHealth: ${health.summary}`);
  console.log("Metrics found in the last 7 days:", health.metrics_found_last_7_days);
  if (!health.garmin_key_exchange_ok) process.exit(1);

  const r = await service.getReadinessToday({});
  console.log(`\n${r.summary}`);
  console.log("Reasons:", r.reasons);
  console.log("Verdict inputs:");
  console.table(
    Object.fromEntries(Object.entries(r.verdict_inputs).filter(([k]) => k !== "source").map(([k, v]) => [k, v])),
  );
  console.log("Last night:", r.last_night);
  console.log("HRV (Garmin):", r.hrv);
  console.log("Body Battery:", r.body_battery);
  console.log("Yesterday:", { ...r.yesterday, activities: r.yesterday.activities?.map((a) => `${a.type} ${a.duration_min} min, avg HR ${a.avg_hr_bpm}`) });
  console.log(`\nGarmin calls made: ${client.requestCount}`);
  console.log("Compare HRV, resting HR and sleep above with the Garmin Connect app.");

  if (process.argv.includes("--shapes")) {
    const today = todayInZone(timeZone);
    const from = addDays(today, -2);
    const probes: Array<[string, string, Record<string, string>?]> = [
      ["daily summaries", "/usersummary-service/v2/dailysummaries", { startDate: from, endDate: today }],
      ["hrv range", `/hrv-service/hrv/daily/${from}/${today}`],
      ["sleep summaries", "/sleep-service/sleep/dailySleepSummariesByDate", { startDate: from, endDate: today }],
      ["sleep one night", "/sleep-service/sleep/dailySleep", { date: today }],
      ["body battery", "/wellness-service/wellness/bodyBattery/reports/daily", { startDate: from, endDate: today }],
      ["stress", `/usersummary-service/stats/stress/daily/${from}/${today}`],
      ["activities", "/activitylist-service/activities/search/activities", { start: "0", limit: "1" }],
      ["heart rate zones", "/biometric-service/heartRateZones/v2"],
    ];
    const probe = new GarminClient({ tokens });
    for (const [name, path, query] of probes) {
      try {
        console.log(`\n=== ${name}: ${path}`);
        console.log(JSON.stringify(shape(await probe.get(path, query)), null, 1));
      } catch (e) {
        console.log(`   failed: ${e instanceof GarminError ? `${e.kind} (${e.status})` : "unexpected error"}`);
      }
    }
  }
} catch (e) {
  console.error(e instanceof GarminError ? e.message : `Unexpected failure: ${e instanceof Error ? e.name : typeof e}`);
  process.exit(1);
}
