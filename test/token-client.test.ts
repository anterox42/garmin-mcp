import { describe, expect, it } from "vitest";
import { GarminClient } from "../src/garmin/client.js";
import { GarminError } from "../src/garmin/errors.js";
import { jwtExpiration, TokenProvider, TOKEN_PATH } from "../src/garmin/token.js";
import { encryptedCache, memoryStore } from "../src/platform/store.js";
import { createGarminMock, makeJwt, MOCK_API_KEY } from "./helpers/garmin-mock.js";
import { harness, TODAY } from "./helpers/harness.js";

const HOUR = 3600_000;

function setup(start = Date.parse(`${TODAY}T07:00:00Z`)) {
  let nowMs = start;
  const now = () => nowMs;
  const mock = createGarminMock({ today: TODAY, now });
  const store = memoryStore(now);
  const provider = () => new TokenProvider({ apiKey: MOCK_API_KEY, store: encryptedCache(store, MOCK_API_KEY), fetch: mock.fetch, now });
  return { mock, store, provider, advance: (ms: number) => (nowMs += ms) };
}

describe("jwtExpiration", () => {
  it("reads exp from a base64url payload", () => {
    expect(jwtExpiration(makeJwt(1_800_000_000))).toBe(1_800_000_000);
  });
  it("rejects anything that is not a JWT with exp", () => {
    expect(() => jwtExpiration("opaque-token")).toThrow();
    expect(() => jwtExpiration("a.bm90LWpzb24.c")).toThrow();
    expect(() => jwtExpiration(`a.${btoa(JSON.stringify({ sub: "x" }))}.c`)).toThrow();
  });
});

describe("TokenProvider", () => {
  it("exchanges the key once and reuses the token, across instances", async () => {
    const { mock, provider } = setup();
    const first = provider();
    const a = await first.token();
    const b = await first.token();
    const c = await provider().token(); // a later request: no in-memory copy
    expect(a.accessToken).toBe(b.accessToken);
    expect(c.accessToken).toBe(a.accessToken);
    expect(mock.tokenRequests()).toHaveLength(1);
  });

  it("shares one exchange between concurrent callers", async () => {
    const { mock, provider } = setup();
    const p = provider();
    const tokens = await Promise.all([p.token(), p.token(), p.token()]);
    expect(new Set(tokens.map((t) => t.accessToken)).size).toBe(1);
    expect(mock.tokenRequests()).toHaveLength(1);
  });

  it("replaces the token once less than an hour of it remains", async () => {
    const { mock, provider, advance } = setup();
    const first = await provider().token();
    advance(22.9 * HOUR);
    expect((await provider().token()).accessToken).toBe(first.accessToken);
    advance(0.2 * HOUR);
    expect((await provider().token()).accessToken).not.toBe(first.accessToken);
    expect(mock.tokenRequests()).toHaveLength(2);
  });

  it("does not reuse a token cached for another key", async () => {
    const { mock, store } = setup();
    const now = () => Date.parse(`${TODAY}T07:00:00Z`);
    await new TokenProvider({ apiKey: MOCK_API_KEY, store: encryptedCache(store, MOCK_API_KEY), fetch: mock.fetch, now }).token();
    const other = new TokenProvider({ apiKey: "another-key", store: encryptedCache(store, "another-key"), fetch: mock.fetch, now });
    await expect(other.token()).rejects.toMatchObject({ kind: "key_invalid", status: 401 });
  });

  it("explains an expired key without leaking it", async () => {
    const mock = createGarminMock({ today: TODAY });
    const provider = new TokenProvider({ apiKey: "expired-key-value", store: memoryStore(), fetch: mock.fetch });
    const error = await provider.token().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GarminError);
    expect((error as GarminError).message).toMatch(/wrangler secret put GARMIN_API_KEY/);
    expect((error as GarminError).message).not.toContain("expired-key-value");
  });

  it("maps network failures and unreadable answers", async () => {
    const down = new TokenProvider({ apiKey: "k", store: memoryStore(), fetch: async () => { throw new TypeError("fetch failed"); } });
    await expect(down.token()).rejects.toMatchObject({ kind: "network", path: TOKEN_PATH });
    const odd = new TokenProvider({ apiKey: "k", store: memoryStore(), fetch: async () => new Response("<html>challenge</html>") });
    await expect(odd.token()).rejects.toMatchObject({ kind: "unexpected" });
    const blocked = new TokenProvider({ apiKey: "k", store: memoryStore(), fetch: async () => new Response("", { status: 403 }) });
    await expect(blocked.token()).rejects.toMatchObject({ kind: "forbidden", status: 403 });
  });

  it("does not exchange the key on every call when Garmin issues a short-lived token", async () => {
    // In the key's last hours a new token already has less than the usual refresh window left.
    const h = harness({ tokenLifetimeSeconds: 40 * 60 });
    await h.service.getReadinessToday({});
    expect(h.mock.tokenRequests()).toHaveLength(1);
    await h.request().service.getDailyMetrics({ start_date: TODAY, end_date: TODAY });
    expect(h.mock.tokenRequests()).toHaveLength(1);
    // Past half its life it is replaced, once.
    h.advance(25 * 60_000);
    const later = h.request();
    await later.client.get("/biometric-service/heartRateZones/v2");
    await later.client.get("/biometric-service/heartRateZones/v2");
    expect(h.mock.tokenRequests()).toHaveLength(2);
  });

  it("retries the exchange once after a network failure or a 5xx, and never after a refusal", async () => {
    const jwt = makeJwt(Math.floor(Date.now() / 1000) + 86_400);
    const flaky = (first: () => Response | never) => {
      let calls = 0;
      const provider = new TokenProvider({
        apiKey: "k",
        store: memoryStore(),
        sleep: async () => {},
        fetch: async () => (++calls === 1 ? first() : new Response(jwt)),
      });
      return { provider, calls: () => calls };
    };
    const network = flaky(() => {
      throw new TypeError("fetch failed");
    });
    await expect(network.provider.token()).resolves.toMatchObject({ accessToken: jwt });
    expect(network.provider.exchangeCount).toBe(2);
    const upstream = flaky(() => new Response("", { status: 502 }));
    await expect(upstream.provider.token()).resolves.toMatchObject({ accessToken: jwt });
    const refused = flaky(() => new Response("", { status: 401 }));
    await expect(refused.provider.token()).rejects.toMatchObject({ kind: "key_invalid" });
    expect(refused.calls()).toBe(1);
  });

  it("refuses an empty key", () => {
    expect(() => new TokenProvider({ apiKey: "  ", store: memoryStore() })).toThrow(GarminError);
  });
});

describe("GarminClient", () => {
  it("sends the bearer token and returns JSON, or null for an empty body", async () => {
    const { mock, client, tokens } = harness();
    const zones = await client.get("/biometric-service/heartRateZones/v2");
    expect(zones).toEqual([expect.objectContaining({ maxHeartRateUsed: 186 })]);
    expect(mock.dataRequests()).toEqual(["GET /biometric-service/heartRateZones/v2"]);

    const empty = new GarminClient({ tokens, fetch: async () => new Response(""), sleep: async () => {} });
    expect(await empty.get("/anything")).toBeNull();
    const html = new GarminClient({ tokens, fetch: async () => new Response("<html>"), sleep: async () => {} });
    await expect(html.get("/anything")).rejects.toMatchObject({ kind: "unexpected" });
  });

  it("gets a fresh token once when Garmin answers 401, then succeeds", async () => {
    const { mock, client } = harness();
    await client.get("/biometric-service/heartRateZones/v2");
    mock.revokeTokens();
    await expect(client.get("/biometric-service/heartRateZones/v2")).resolves.toBeTruthy();
    expect(mock.tokenRequests()).toHaveLength(2);
  });

  it("gives up with key_invalid when a fresh token is refused too", async () => {
    const { mock, client } = harness();
    mock.failNext(401, 2);
    await expect(client.get("/biometric-service/heartRateZones/v2")).rejects.toMatchObject({ kind: "key_invalid" });
    expect(mock.dataRequests()).toHaveLength(2);
  });

  it("retries a 5xx once", async () => {
    const { mock, client } = harness();
    mock.failNext(503);
    await expect(client.get("/biometric-service/heartRateZones/v2")).resolves.toBeTruthy();
    mock.failNext(500, 2);
    await expect(client.get("/biometric-service/heartRateZones/v2")).rejects.toMatchObject({ kind: "upstream", status: 500 });
  });

  it("retries once when the response body fails to arrive", async () => {
    const h = harness();
    let broken = 0;
    const breaking: typeof fetch = async (input, init) => {
      const response = await h.mock.fetch(input, init);
      if (broken++ > 0) return response;
      return new Response(new ReadableStream({ start: (c) => c.error(new DOMException("timed out", "TimeoutError")) }));
    };
    const client = new GarminClient({ tokens: h.tokens, fetch: breaking, sleep: async () => {} });
    await expect(client.get("/biometric-service/heartRateZones/v2")).resolves.toBeTruthy();
    const always: typeof fetch = async () => new Response(new ReadableStream({ start: (c) => c.error(new Error("reset")) }));
    const dead = new GarminClient({ tokens: h.tokens, fetch: always, sleep: async () => {} });
    await expect(dead.get("/biometric-service/heartRateZones/v2")).rejects.toMatchObject({ kind: "network" });
  });

  it("stops calling Garmin for the rest of the request after a rate limit", async () => {
    const { mock, client } = harness();
    mock.failNext(429);
    await expect(client.get("/biometric-service/heartRateZones/v2")).rejects.toMatchObject({ kind: "rate_limited" });
    await expect(client.get("/hrv-service/hrv/daily/2026-12-12/2026-12-13")).rejects.toMatchObject({ kind: "rate_limited", path: "/hrv-service/hrv/daily/2026-12-12/2026-12-13" });
    expect(mock.dataRequests()).toHaveLength(1);
    // A 404 on one path says nothing about the others.
    const other = harness();
    other.mock.failNext(404);
    await expect(other.client.get("/biometric-service/heartRateZones/v2")).rejects.toMatchObject({ kind: "not_found" });
    await expect(other.client.get("/biometric-service/heartRateZones/v2")).resolves.toBeTruthy();
  });

  it("never retries a 429, 400, 403 or 404", async () => {
    for (const [status, kind] of [[429, "rate_limited"], [400, "bad_request"], [403, "forbidden"], [404, "not_found"]] as const) {
      const { mock, client } = harness();
      mock.failNext(status);
      await expect(client.get("/biometric-service/heartRateZones/v2")).rejects.toMatchObject({ kind, status });
      expect(mock.dataRequests()).toHaveLength(1);
    }
  });

  it("stops at its request budget", async () => {
    const { client } = harness({ maxRequests: 2 });
    await client.get("/biometric-service/heartRateZones/v2");
    await client.get("/biometric-service/heartRateZones/v2");
    await expect(client.get("/biometric-service/heartRateZones/v2")).rejects.toMatchObject({ kind: "budget" });
    expect(client.requestCount).toBe(2);
  });

  it("runs calls one at a time, in order", async () => {
    const h = harness();
    let active = 0;
    let peak = 0;
    const slow: typeof fetch = async (input, init) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      const response = await h.mock.fetch(input, init);
      active--;
      return response;
    };
    const client = new GarminClient({ tokens: h.tokens, fetch: slow, sleep: async () => {} });
    await h.tokens.token();
    await Promise.all([1, 2, 3, 4].map(() => client.get("/biometric-service/heartRateZones/v2")));
    expect(peak).toBe(1);
  });

  it("keeps error messages free of tokens and query strings", async () => {
    const { mock, client } = harness();
    mock.failNext(400);
    const error = (await client.get("/usersummary-service/v2/dailysummaries", { startDate: "2026-01-01", endDate: "2026-12-01" }).catch((e: unknown) => e)) as GarminError;
    expect(error.message).not.toMatch(/eyJ|startDate|Bearer/);
    expect(error.path).toBe("/usersummary-service/v2/dailysummaries");
  });
});
