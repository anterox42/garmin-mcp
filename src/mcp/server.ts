import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { GarminError } from "../garmin/errors.js";
import { type HealthService, InputError, LIMITS, SERVER_VERSION } from "../service.js";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: true };

/** Runs a tool body and turns its outcome into an MCP result. Nothing unexpected reaches the client verbatim. */
async function run(name: string, body: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await body()) }] };
  } catch (error) {
    if (error instanceof InputError || error instanceof GarminError) {
      return { isError: true, content: [{ type: "text", text: error.message }] };
    }
    // Log the kind of failure only: an arbitrary error message could carry data.
    console.error(`tool ${name} failed: ${error instanceof Error ? error.name : typeof error}`);
    return { isError: true, content: [{ type: "text", text: "The server hit an unexpected error handling this request." }] };
  }
}

export function buildServer(service: HealthService): McpServer {
  const server = new McpServer(
    { name: "garmin-mcp", version: SERVER_VERSION },
    {
      instructions:
        "Read-only access to the owner's own Garmin data. Dates are YYYY-MM-DD in the owner's time zone; a night's sleep and HRV " +
        "belong to the date it ended on. Fields carry their unit in the name (rhr_bpm, sleep_min, hrv_ms). Groups marked " +
        'source "garmin" are Garmin\'s numbers; groups marked "computed" are this server\'s own estimates. ' +
        "Start with get_readiness_today for a morning check. If results look wrong or empty, call health_check.",
    },
  );

  server.registerTool(
    "get_readiness_today",
    {
      title: "Readiness today",
      description:
        "The morning check in one call: last night's sleep, overnight HRV, resting HR, Body Battery at wake, yesterday's stress and " +
        "activities, each against a 60-day personal baseline, plus a green/amber/red verdict with reasons. The verdict is this " +
        "server's estimate (Garmin's Training Readiness is not available). Verdict `unknown` means there is nothing to judge yet: `reasons` says whether the watch has not synced or the baseline is still building.",
      inputSchema: { date: isoDate.optional().describe("Day to assess. Defaults to today.") },
      annotations: READ_ONLY,
    },
    ({ date }) => run("get_readiness_today", () => service.getReadinessToday({ date })),
  );

  server.registerTool(
    "get_daily_metrics",
    {
      title: "Daily metrics",
      description: `One row per day: resting HR, overnight HRV, sleep duration and score, Body Battery, average stress, steps. Up to ${LIMITS.DAILY_METRICS_MAX_DAYS} days per call.`,
      inputSchema: { start_date: isoDate, end_date: isoDate },
      annotations: READ_ONLY,
    },
    (args) => run("get_daily_metrics", () => service.getDailyMetrics(args)),
  );

  server.registerTool(
    "get_sleep",
    {
      title: "Sleep",
      description: `Per-night sleep: duration, score, stages, start and end. Up to ${LIMITS.SLEEP_MAX_DAYS} days per call.`,
      inputSchema: { start_date: isoDate, end_date: isoDate },
      annotations: READ_ONLY,
    },
    (args) => run("get_sleep", () => service.getSleep(args)),
  );

  server.registerTool(
    "get_sleep_trend",
    {
      title: "Sleep trend",
      description: "Average sleep over the last N days compared with the 60 days before them: duration, score, deep, REM, awake.",
      inputSchema: {
        days: z.number().int().min(3).max(LIMITS.SLEEP_TREND_MAX_DAYS).optional().describe("Recent window in days. Default 14."),
      },
      annotations: READ_ONLY,
    },
    ({ days }) => run("get_sleep_trend", () => service.getSleepTrend({ days })),
  );

  server.registerTool(
    "get_hrv",
    {
      title: "HRV",
      description: `Overnight HRV per night with Garmin's weekly average, status and baseline band. Up to ${LIMITS.HRV_MAX_DAYS} days per call.`,
      inputSchema: { start_date: isoDate, end_date: isoDate },
      annotations: READ_ONLY,
    },
    (args) => run("get_hrv", () => service.getHrv(args)),
  );

  server.registerTool(
    "get_activities",
    {
      title: "Activities",
      description:
        "Activities in a date range, newest first, each with type, duration, distance, heart rate and training effect. " +
        "Filter with a Garmin activity type key such as running, cycling, strength_training, lap_swimming.",
      inputSchema: {
        start_date: isoDate,
        end_date: isoDate,
        activity_type: z.string().regex(/^[a-z0-9_]{1,64}$/, "A Garmin type key such as running").optional(),
        limit: z.number().int().min(1).max(LIMITS.ACTIVITIES_MAX).optional().describe("Default 50."),
      },
      annotations: READ_ONLY,
    },
    (args) => run("get_activities", () => service.getActivities(args)),
  );

  server.registerTool(
    "get_activity",
    {
      title: "Activity",
      description: "Everything Garmin Connect stores about one activity. Get the id from get_activities.",
      inputSchema: { activity_id: z.union([z.number().int().positive(), z.string().regex(/^[1-9]\d{0,19}$/)]) },
      annotations: READ_ONLY,
    },
    ({ activity_id }) => run("get_activity", () => service.getActivity({ activity_id })),
  );

  server.registerTool(
    "get_training_load",
    {
      title: "Training load (estimate)",
      description:
        "Estimated training load: Banister TRIMP per day from activity duration and average heart rate, and the acute (7 day) to " +
        "chronic (28 day) ratio. This server's estimate, not Garmin's Training Status.",
      inputSchema: {
        days: z.number().int().min(7).max(LIMITS.LOAD_MAX_DAYS).optional().describe("Days of daily load to return. Default 28."),
      },
      annotations: READ_ONLY,
    },
    ({ days }) => run("get_training_load", () => service.getTrainingLoad({ days })),
  );

  server.registerTool(
    "get_baselines",
    {
      title: "Baselines",
      description: "60-day mean and standard deviation (today excluded) for HRV, resting HR, sleep duration, sleep score, Body Battery at wake and stress.",
      annotations: READ_ONLY,
    },
    () => run("get_baselines", () => service.getBaselines()),
  );

  server.registerTool(
    "health_check",
    {
      title: "Health check",
      description:
        "Checks the chain end to end: the Garmin key still exchanges for a token, when data last arrived, which metrics were found, " +
        "cache and call counts, and days until the Garmin key expires. Returns no secrets.",
      annotations: READ_ONLY,
    },
    () => run("health_check", () => service.healthCheck()),
  );

  return server;
}
