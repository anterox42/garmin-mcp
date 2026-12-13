import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mcp, PASSPHRASE, pkce, startGarmin, startWorker, type Worker } from "./helpers.js";

const REDIRECT = "http://localhost:3118/callback";
const STATIC_TOKEN = "e2e-static-token-0123456789abcdef0123456789abcdef";

describe("Worker with dynamic registration enabled (lets the test act as a client)", () => {
  let garmin: Awaited<ReturnType<typeof startGarmin>>;
  let worker: Worker;
  let clientId = "";
  let accessToken = "";
  let refreshToken = "";

  beforeAll(async () => {
    garmin = await startGarmin(8799);
    worker = await startWorker(8787, { GARMIN_BASE_URL: garmin.url, ALLOW_DCR: "true", MCP_STATIC_TOKEN: STATIC_TOKEN });
  });
  afterAll(async () => {
    await worker?.stop();
    garmin?.server.close();
  });

  const authorizeUrl = (challenge: string, extra: Record<string, string> = {}) =>
    `${worker.origin}/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      state: "state-123",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: `${worker.origin}/mcp`,
      scope: "garmin:read",
      ...extra,
    })}`;

  const submit = (url: string, passphrase: string) =>
    fetch(url, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ passphrase }) });

  it("challenges an unauthenticated MCP request the way Claude requires", async () => {
    for (const res of [await mcp(worker.origin, null, "tools/list"), await mcp(worker.origin, "not-a-real-token", "tools/list")]) {
      expect(res.status).toBe(401);
      const challenge = res.headers.get("www-authenticate") ?? "";
      expect(challenge).toMatch(/^Bearer /);
      expect(challenge).toContain(`resource_metadata="${worker.origin}/.well-known/oauth-protected-resource/mcp"`);
    }
    expect(garmin.mock.requests).toEqual([]);
  });

  it("publishes protected resource and authorization server metadata", async () => {
    const prm = (await (await fetch(`${worker.origin}/.well-known/oauth-protected-resource/mcp`)).json()) as any;
    expect(prm.resource).toBe(`${worker.origin}/mcp`);
    expect(prm.authorization_servers).toEqual([worker.origin]);
    expect(prm.scopes_supported).toEqual(["garmin:read"]);

    const as = (await (await fetch(`${worker.origin}/.well-known/oauth-authorization-server`)).json()) as any;
    expect(as.issuer).toBe(worker.origin);
    expect(as.authorization_endpoint).toBe(`${worker.origin}/authorize`);
    expect(as.token_endpoint).toBe(`${worker.origin}/oauth/token`);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    expect(as.token_endpoint_auth_methods_supported).toContain("none");
    expect(as.response_types_supported).toContain("code");
    expect(as.grant_types_supported).toEqual(expect.arrayContaining(["authorization_code", "refresh_token"]));
    expect(as.client_id_metadata_document_supported).toBe(true);
  });

  it("serves nothing interesting on other paths", async () => {
    expect(await (await fetch(`${worker.origin}/`)).text()).toMatch(/private, single-user/);
    expect((await fetch(`${worker.origin}/.env`)).status).toBe(404);
    expect((await fetch(`${worker.origin}/robots.txt`)).status).toBe(200);
  });

  it("registers a client only for allowed redirect URIs", async () => {
    const register = (redirect_uris: string[]) =>
      fetch(`${worker.origin}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "e2e", redirect_uris, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
      });
    expect((await register(["https://evil.example/callback"])).status).toBe(403);
    expect((await register([REDIRECT, "https://evil.example/callback"])).status).toBe(403);
    const ok = await register([REDIRECT]);
    expect(ok.status).toBe(201);
    clientId = ((await ok.json()) as any).client_id;
    expect(clientId).toBeTruthy();
  });

  it("refuses a client or destination outside the policy", async () => {
    const { challenge } = pkce();
    expect((await fetch(authorizeUrl(challenge, { client_id: "https://evil.example/client.json" }))).status).toBe(403);
    expect((await fetch(authorizeUrl(challenge, { redirect_uri: "https://evil.example/cb" }))).status).toBe(403);
    // Allowed by policy but not registered for this client: the library refuses it.
    const res = await fetch(authorizeUrl(challenge, { redirect_uri: "http://127.0.0.1:3118/callback" }), { redirect: "manual" });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain('name="passphrase"');
  });

  it("requires PKCE", async () => {
    const url = new URL(authorizeUrl("x"));
    url.searchParams.delete("code_challenge");
    url.searchParams.delete("code_challenge_method");
    const res = await fetch(url, { redirect: "manual" });
    expect([302, 400]).toContain(res.status);
    if (res.status === 302) expect(res.headers.get("location")).toMatch(/error=invalid_request/);
    const posted = await submit(url.toString(), PASSPHRASE);
    expect(posted.headers.get("location") ?? "").not.toMatch(/[?&]code=/);
  });

  it("completes the whole flow: form, passphrase, code, token, tools", async () => {
    const { verifier, challenge } = pkce();
    const url = authorizeUrl(challenge);

    const form = await fetch(url);
    expect(form.status).toBe(200);
    expect(await form.text()).toContain('name="passphrase"');

    const wrong = await submit(url, "definitely not the passphrase");
    expect(wrong.status).toBe(401);

    const right = await submit(url, PASSPHRASE);
    expect(right.status).toBe(302);
    const back = new URL(right.headers.get("location")!);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("state-123");
    expect(back.searchParams.get("iss")).toBe(worker.origin);
    const code = back.searchParams.get("code")!;
    expect(code).toBeTruthy();

    const exchange = (v: string) =>
      fetch(`${worker.origin}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: v, resource: `${worker.origin}/mcp` }),
      });
    expect((await exchange("wrong-verifier-wrong-verifier-wrong-verifier-123")).status).toBe(400);

    const tokenRes = await exchange(verifier);
    // A failed PKCE attempt may burn the code; if so, that is the safer behaviour and we restart.
    let tokens = (await tokenRes.json()) as any;
    if (tokenRes.status !== 200) {
      const again = pkce();
      const r = await submit(authorizeUrl(again.challenge), PASSPHRASE);
      const c = new URL(r.headers.get("location")!).searchParams.get("code")!;
      const t = await fetch(`${worker.origin}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code: c, redirect_uri: REDIRECT, client_id: clientId, code_verifier: again.verifier }),
      });
      expect(t.status).toBe(200);
      tokens = await t.json();
    }
    expect(tokens.token_type.toLowerCase()).toBe("bearer");
    expect(tokens.expires_in).toBeLessThanOrEqual(3600);
    accessToken = tokens.access_token;
    refreshToken = tokens.refresh_token;
    expect(accessToken).toBeTruthy();
    expect(refreshToken).toBeTruthy();

    const init = await mcp(worker.origin, accessToken, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
    expect(init.status).toBe(200);
    expect(((await init.json()) as any).result.serverInfo.name).toBe("garmin-mcp");

    const list = (await (await mcp(worker.origin, accessToken, "tools/list")).json()) as any;
    expect(list.result.tools).toHaveLength(10);
  });

  it("answers the morning check from (mock) Garmin, then from the cache", async () => {
    const first = await mcp(worker.origin, accessToken, "tools/call", { name: "get_readiness_today", arguments: {} });
    const body = (await first.json()) as any;
    expect(body.result.isError, body.result.content?.[0]?.text).toBeUndefined();
    const data = JSON.parse(body.result.content[0].text);
    expect(data.verdict).toBe("green");
    expect(data.verdict_inputs.hrv_ms.baseline_days).toBe(60);
    expect(garmin.mock.tokenRequests()).toHaveLength(1);
    const calls = garmin.mock.dataRequests().length;
    expect(calls).toBeGreaterThan(3);
    expect(calls).toBeLessThanOrEqual(14);

    const second = (await (await mcp(worker.origin, accessToken, "tools/call", { name: "get_readiness_today", arguments: {} })).json()) as any;
    expect(JSON.parse(second.result.content[0].text).verdict).toBe("green");
    expect(garmin.mock.dataRequests()).toHaveLength(calls);
    expect(garmin.mock.tokenRequests()).toHaveLength(1);

    const health = (await (await mcp(worker.origin, accessToken, "tools/call", { name: "health_check", arguments: {} })).json()) as any;
    expect(JSON.parse(health.result.content[0].text)).toMatchObject({ ok: true, garmin_key_exchange_ok: true });
  });

  it("refreshes the access token, and the new one works", async () => {
    const res = await fetch(`${worker.origin}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }),
    });
    expect(res.status).toBe(200);
    const tokens = (await res.json()) as any;
    expect(tokens.access_token).not.toBe(accessToken);
    expect(tokens.refresh_token).toBeTruthy();
    expect((await mcp(worker.origin, tokens.access_token, "tools/list")).status).toBe(200);

    const dead = await fetch(`${worker.origin}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "not-a-token", client_id: clientId }),
    });
    expect(dead.status).toBe(400);
    expect(((await dead.json()) as any).error).toBe("invalid_grant");
  });

  it("accepts the optional static bearer token, exactly", async () => {
    expect((await mcp(worker.origin, STATIC_TOKEN, "tools/list")).status).toBe(200);
    expect((await mcp(worker.origin, STATIC_TOKEN.slice(0, -1), "tools/list")).status).toBe(401);
    expect((await mcp(worker.origin, `${STATIC_TOKEN}0`, "tools/list")).status).toBe(401);
  });

  it("locks the passphrase form after five attempts in a minute", async () => {
    const { challenge } = pkce();
    const url = authorizeUrl(challenge);
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) statuses.push((await submit(url, `wrong guess ${i}`)).status);
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(5);
    expect(statuses.at(-1)).toBe(429);
    // Even the right passphrase is refused while locked.
    expect((await submit(url, PASSPHRASE)).status).toBe(429);
  });

  it("treats a missing passphrase as a broken deployment, not as a reason to sign anyone out", async () => {
    const vars = { GARMIN_BASE_URL: garmin.url, ALLOW_DCR: "true", MCP_STATIC_TOKEN: STATIC_TOKEN };
    const refresh = () =>
      fetch(`${worker.origin}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }),
      });
    const state = worker.state;
    await worker.stop({ keepState: true });
    worker = await startWorker(8787, { ...vars, OWNER_PASSPHRASE: "short" }, state);
    expect((await mcp(worker.origin, accessToken, "tools/list")).status).toBe(503);
    const refused = await refresh();
    expect(refused.status).toBe(503);
    expect(((await refused.json()) as any).error).toBe("temporarily_unavailable");

    // With the passphrase back, the same connection carries on: nothing was revoked.
    await worker.stop({ keepState: true });
    worker = await startWorker(8787, vars, state);
    expect((await mcp(worker.origin, accessToken, "tools/list")).status).toBe(200);
    const renewed = await refresh();
    expect(renewed.status).toBe(200);
    const tokens = (await renewed.json()) as any;
    accessToken = tokens.access_token;
    refreshToken = tokens.refresh_token;
  });

  it("signs every connection out when the passphrase changes", async () => {
    expect((await mcp(worker.origin, accessToken, "tools/list")).status).toBe(200);
    const state = worker.state;
    await worker.stop({ keepState: true });
    worker = await startWorker(8787, { GARMIN_BASE_URL: garmin.url, ALLOW_DCR: "true", MCP_STATIC_TOKEN: STATIC_TOKEN, OWNER_PASSPHRASE: "a different passphrase 9876543210" }, state);

    const refused = await mcp(worker.origin, accessToken, "tools/list");
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toMatch(/error="invalid_token"/);
    expect(refused.headers.get("www-authenticate")).toContain(`resource_metadata="${worker.origin}/.well-known/oauth-protected-resource/mcp"`);

    // The refresh is refused too, and that revokes the grant for good.
    const refresh = () =>
      fetch(`${worker.origin}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }),
      });
    for (const res of [await refresh(), await refresh()]) {
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error).toBe("invalid_grant");
    }
    // The static token does not depend on the passphrase.
    expect((await mcp(worker.origin, STATIC_TOKEN, "tools/list")).status).toBe(200);
  });
});

describe("Worker with the default configuration", () => {
  let worker: Worker;
  beforeAll(async () => {
    worker = await startWorker(8788, {});
  });
  afterAll(async () => {
    await worker?.stop();
  });

  it("offers no dynamic registration", async () => {
    const as = (await (await fetch(`${worker.origin}/.well-known/oauth-authorization-server`)).json()) as any;
    expect(as.registration_endpoint).toBeUndefined();
    expect(as.client_id_metadata_document_supported).toBe(true);
    const res = await fetch(`${worker.origin}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://localhost:3118/callback"] }),
    });
    expect(res.status).toBe(404);
  });

  it("has no static token unless one is configured", async () => {
    for (const guess of ["", "undefined", "null", "x".repeat(32)]) {
      expect((await mcp(worker.origin, guess, "tools/list")).status).toBe(401);
    }
  });

  it("refuses an unknown client at the token endpoint without fetching its metadata document", async () => {
    const attempt = (body: Record<string, string>, headers: Record<string, string> = {}) =>
      fetch(`${worker.origin}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams({ grant_type: "authorization_code", code: "x", ...body }),
      });
    const started = Date.now();
    // 192.0.2.1 is a documentation address that never answers: a fetch would hang for seconds.
    for (const res of [
      await attempt({ client_id: "https://192.0.2.1/slow.json" }),
      await attempt({ client_id: "https://claude.ai.attacker.example/client.json" }),
      await attempt({ client_id: "https://claude.ai/ok.json" }, { Authorization: `Basic ${btoa("https%3A%2F%2F192.0.2.1%2Fslow.json:")}` }),
      await attempt({ client_id: "made-up" }),
      await attempt({}),
      // No client_id, and an assertion whose (unverified) issuer the library would otherwise fetch.
      await attempt({
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: `${btoa('{"alg":"RS256"}')}.${btoa('{"iss":"https://192.0.2.1/c.json"}')}.AA`,
      }),
      await attempt({ client_id: "https://claude.ai/ok.json", client_assertion_type: "x", client_assertion: "y" }),
    ]) {
      expect(res.status).toBe(401);
      expect(((await res.json()) as any).error).toBe("invalid_client");
    }
    expect(Date.now() - started).toBeLessThan(3000);
    const huge = await attempt({ client_id: "https://claude.ai/ok.json", padding: "x".repeat(20_000) });
    expect(huge.status).toBe(413);
  });

  it("refuses a self-issued client id", async () => {
    const res = await fetch(`${worker.origin}/authorize?${new URLSearchParams({ response_type: "code", client_id: "made-up", redirect_uri: "http://localhost:3118/callback", code_challenge: "x", code_challenge_method: "S256" })}`);
    expect(res.status).toBe(403);
  });
});

describe("Worker whose passphrase secret is missing", () => {
  let worker: Worker;
  beforeAll(async () => {
    worker = await startWorker(8790, { OWNER_PASSPHRASE: "short", MCP_STATIC_TOKEN: STATIC_TOKEN });
  });
  afterAll(async () => {
    await worker?.stop();
  });

  it("refuses to authorize, without treating it as a passphrase change", async () => {
    const res = await fetch(`${worker.origin}/authorize?${new URLSearchParams({ response_type: "code", client_id: "https://claude.ai/x", redirect_uri: "https://claude.ai/api/mcp/auth_callback" })}`);
    expect(res.status).toBe(503);
    expect((await mcp(worker.origin, STATIC_TOKEN, "tools/list")).status).toBe(200);
  });
});

describe("Worker with mistakes in its settings", () => {
  let worker: Worker;
  beforeAll(async () => {
    // A path and capitals in PUBLIC_URL are forgiven; a made-up time zone is explained.
    worker = await startWorker(8789, { PUBLIC_URL: "http://LOCALHOST:8789/mcp", TIMEZONE: "Madrid", MCP_STATIC_TOKEN: STATIC_TOKEN });
  });
  afterAll(async () => {
    await worker?.stop();
  });

  it("still answers on its pinned origin, and only there", async () => {
    expect((await fetch(`${worker.origin}/`)).status).toBe(200);
    expect((await fetch("http://127.0.0.1:8789/")).status).toBe(404);
  });

  it("names the wrong setting instead of failing with a bare 500", async () => {
    const res = await mcp(worker.origin, STATIC_TOKEN, "tools/list");
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).toMatch(/TIMEZONE is not an IANA time zone/);
    expect(text).not.toContain("Madrid\"");
  });
});
