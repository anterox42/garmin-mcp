import { describe, expect, it } from "vitest";
import { handleMcpRequest } from "../src/mcp/http.js";
import { addDays } from "../src/core/dates.js";
import { harness, TODAY } from "./helpers/harness.js";

let id = 0;
const rpc = (method: string, params?: unknown) =>
  new Request("https://garmin-mcp.example.workers.dev/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });

async function call(h: ReturnType<typeof harness>, method: string, params?: unknown) {
  const res = await handleMcpRequest(rpc(method, params), h.request().service);
  expect(res.headers.get("content-type")).toContain("application/json");
  return (await res.json()) as { result?: any; error?: { code: number; message: string } };
}

const tool = (h: ReturnType<typeof harness>, name: string, args: Record<string, unknown> = {}) => call(h, "tools/call", { name, arguments: args });

describe("MCP over stateless HTTP", () => {
  it("initializes without a session", async () => {
    const h = harness();
    const res = await handleMcpRequest(rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }), h.service);
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBeNull();
    const body = (await res.json()) as any;
    expect(body.result.serverInfo).toMatchObject({ name: "garmin-mcp" });
    expect(body.result.capabilities.tools).toBeDefined();
    expect(body.result.instructions).toMatch(/get_readiness_today/);
  });

  it("lists exactly the read-only tools, each with a schema", async () => {
    const { result } = await call(harness(), "tools/list");
    expect(result.tools.map((t: any) => t.name).sort()).toEqual(
      ["get_activities", "get_activity", "get_baselines", "get_daily_metrics", "get_hrv", "get_readiness_today", "get_sleep", "get_sleep_trend", "get_training_load", "health_check"].sort(),
    );
    for (const t of result.tools) {
      expect(t.annotations, t.name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(t.inputSchema.type, t.name).toBe("object");
      expect(t.description.length, t.name).toBeGreaterThan(20);
    }
    const daily = result.tools.find((t: any) => t.name === "get_daily_metrics");
    expect(daily.inputSchema.required).toEqual(["start_date", "end_date"]);
  });

  it("runs the morning check end to end", async () => {
    const { result } = await tool(harness(), "get_readiness_today");
    expect(result.isError).toBeUndefined();
    const data = JSON.parse(result.content[0].text);
    expect(data).toMatchObject({ date: TODAY, verdict: "green", data_status: "complete" });
    expect(typeof data.summary).toBe("string");
  });

  it("runs every tool with valid input", async () => {
    const h = harness();
    const range = { start_date: addDays(TODAY, -6), end_date: TODAY };
    const calls: Array<[string, Record<string, unknown>]> = [
      ["get_daily_metrics", range],
      ["get_sleep", range],
      ["get_sleep_trend", { days: 7 }],
      ["get_hrv", range],
      ["get_activities", { ...range, activity_type: "running", limit: 10 }],
      ["get_activity", { activity_id: "202612120" }],
      ["get_activity", { activity_id: 202612120 }],
      ["get_training_load", {}],
      ["get_baselines", {}],
      ["health_check", {}],
    ];
    for (const [name, args] of calls) {
      const { result } = await tool(h, name, args);
      expect(result.isError, `${name}: ${result.content?.[0]?.text}`).toBeUndefined();
      expect(typeof JSON.parse(result.content[0].text).summary, name).toBe("string");
    }
  });

  it("rejects malformed arguments before they reach Garmin", async () => {
    const h = harness();
    for (const [name, args] of [
      ["get_daily_metrics", { start_date: "12/01/2026", end_date: TODAY }],
      ["get_daily_metrics", { start_date: TODAY }],
      ["get_activities", { start_date: TODAY, end_date: TODAY, activity_type: "running&start=0" }],
      ["get_activities", { start_date: TODAY, end_date: TODAY, limit: 5000 }],
      ["get_activity", { activity_id: "1/../../x" }],
      ["get_sleep_trend", { days: 1.5 }],
    ] as const) {
      const out = await tool(h, name, args);
      const failed = out.error !== undefined || out.result?.isError === true;
      expect(failed, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
    expect(h.mock.dataRequests()).toEqual([]);
  });

  it("returns service errors as tool errors with a useful message", async () => {
    const { result } = await tool(harness(), "get_daily_metrics", { start_date: addDays(TODAY, -200), end_date: TODAY });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/at most 90/);

    const dead = await tool(harness({ apiKey: "another-key" }), "get_readiness_today");
    expect(dead.result.isError).toBe(true);
    expect(dead.result.content[0].text).toMatch(/wrangler secret put GARMIN_API_KEY/);
  });

  it("hides unexpected failures", async () => {
    const h = harness();
    const service = h.request().service;
    service.getBaselines = async () => {
      throw new Error("secret detail: eyJhbGciOi");
    };
    const res = await handleMcpRequest(rpc("tools/call", { name: "get_baselines", arguments: {} }), service);
    const body = (await res.json()) as any;
    expect(body.result.isError).toBe(true);
    expect(JSON.stringify(body)).not.toContain("secret detail");
  });

  it("answers unknown tools and non-POST methods cleanly", async () => {
    const unknown = await tool(harness(), "delete_everything");
    expect(unknown.error !== undefined || unknown.result?.isError === true).toBe(true);
    for (const method of ["GET", "DELETE"]) {
      const res = await handleMcpRequest(new Request("https://x.example/mcp", { method }), harness().service);
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
    }
  });
});
