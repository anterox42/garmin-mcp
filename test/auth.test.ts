import { AuthorizationError, CimdFetchError, type AuthRequest, type ConsentDescription, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { describe, expect, it } from "vitest";
import { constantTimeEqual, handleAuthorize, limiterKey, passphraseFingerprint, readTextCapped, staticTokenMatches, type AuthorizeEnv } from "../src/auth/authorize.js";
import { isAllowedClientId, isAllowedRedirectUri, parseHostList } from "../src/auth/policy.js";

const PASSPHRASE = "correct horse battery staple";
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const CLAUDE_CLIENT = "https://claude.ai/oauth/mcp-client-metadata";

describe("redirect URI policy", () => {
  it("allows Claude's callback and loopback /callback on any port", () => {
    for (const ok of [CLAUDE_CALLBACK, "https://claude.com/api/mcp/auth_callback", "http://localhost:3118/callback", "http://127.0.0.1:54321/callback", "http://localhost/callback"]) {
      expect(isAllowedRedirectUri(ok), ok).toBe(true);
    }
  });
  it("rejects everything else", () => {
    for (const bad of [
      "https://evil.example/api/mcp/auth_callback",
      "https://claude.ai.evil.example/api/mcp/auth_callback",
      "https://claude.ai/api/mcp/auth_callback/../x",
      "https://claude.ai/api/mcp/auth_callback?x=1",
      "http://claude.ai/api/mcp/auth_callback",
      "https://localhost:3118/callback",
      "http://localhost:3118/other",
      "http://localhost.evil.example/callback",
      "http://user@localhost:3118/callback",
      "http://localhost:3118/callback#frag",
      "http://[::1]:3118/callback",
      "http://192.168.1.10:3118/callback",
      "javascript:alert(1)",
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "",
      null,
      undefined,
    ]) {
      expect(isAllowedRedirectUri(bad), String(bad)).toBe(false);
    }
  });
});

describe("client policy", () => {
  const hosts = parseHostList("claude.ai, Claude.com ,anthropic.com");
  it("allows https metadata documents on an allowed domain or its subdomains", () => {
    expect(isAllowedClientId(CLAUDE_CLIENT, hosts, false)).toBe(true);
    expect(isAllowedClientId("https://console.anthropic.com/oauth/client.json", hosts, false)).toBe(true);
    expect(isAllowedClientId("https://claude.com/x", hosts, false)).toBe(true);
  });
  it("rejects look-alikes, http, and registered ids unless registration is on", () => {
    for (const bad of ["https://evil.example/claude.ai", "https://claude.ai.evil.example/c", "https://notclaude.ai/c", "http://claude.ai/c", "", null, undefined]) {
      expect(isAllowedClientId(bad, hosts, false), String(bad)).toBe(false);
    }
    expect(isAllowedClientId("abc123", hosts, false)).toBe(false);
    expect(isAllowedClientId("abc123", hosts, true)).toBe(true);
    expect(isAllowedClientId("https://evil.example/c", hosts, true)).toBe(false);
  });
  it("falls back to the defaults for an empty or malformed list", () => {
    expect(parseHostList(undefined)).toEqual(["claude.ai", "claude.com", "anthropic.com"]);
    expect(parseHostList(" , https://x/ ")).toEqual(["claude.ai", "claude.com", "anthropic.com"]);
  });
});

describe("constantTimeEqual", () => {
  it("compares by value, whatever the lengths", async () => {
    expect(await constantTimeEqual("a".repeat(40), "a".repeat(40))).toBe(true);
    expect(await constantTimeEqual("a".repeat(40), `${"a".repeat(39)}b`)).toBe(false);
    expect(await constantTimeEqual("short", "a much longer string")).toBe(false);
    expect(await constantTimeEqual("", "")).toBe(true);
  });
});

describe("staticTokenMatches", () => {
  const token = "a".repeat(20) + "B".repeat(20);
  it("accepts only the exact configured token", async () => {
    expect(await staticTokenMatches(token, token)).toBe(true);
    expect(await staticTokenMatches(token, `  ${token}\n`)).toBe(true);
    expect(await staticTokenMatches(`${token}x`, token)).toBe(false);
    expect(await staticTokenMatches(token.toLowerCase(), token)).toBe(false);
  });
  it("is off when nothing, or something too short, is configured", async () => {
    expect(await staticTokenMatches("", "")).toBe(false);
    expect(await staticTokenMatches("", undefined)).toBe(false);
    expect(await staticTokenMatches("undefined", undefined)).toBe(false);
    expect(await staticTokenMatches("short-token", "short-token")).toBe(false);
    expect(await staticTokenMatches("x".repeat(31), "x".repeat(31))).toBe(false);
    expect(await staticTokenMatches("x".repeat(32), "x".repeat(32))).toBe(true);
  });
});

function fakeProvider(overrides: Partial<OAuthHelpers> = {}) {
  const calls = { parse: 0, describe: 0, complete: [] as unknown[] };
  const provider = {
    async parseAuthRequest(request: Request): Promise<AuthRequest> {
      calls.parse++;
      const q = new URL(request.url).searchParams;
      if (q.get("response_type") !== "code") throw new AuthorizationError("unsupported_response_type", { description: "Only code is supported." });
      return {
        responseType: "code",
        clientId: q.get("client_id")!,
        redirectUri: q.get("redirect_uri")!,
        scope: (q.get("scope") ?? "").split(" ").filter(Boolean),
        state: q.get("state") ?? "",
        codeChallenge: q.get("code_challenge") ?? undefined,
        codeChallengeMethod: "S256",
        resource: "https://garmin-mcp.example.workers.dev/mcp",
      };
    },
    async describeConsent(request: AuthRequest): Promise<ConsentDescription> {
      calls.describe++;
      const redirect = new URL(request.redirectUri);
      return {
        clientId: request.clientId,
        clientName: 'Claude <script>alert("x")</script>',
        clientDomain: "claude.ai",
        redirectUri: request.redirectUri,
        redirectHost: redirect.hostname,
        redirectIsLoopback: redirect.hostname === "localhost" || redirect.hostname === "127.0.0.1",
        scope: request.scope,
      };
    },
    async completeAuthorization(options: unknown) {
      calls.complete.push(options);
      return { redirectTo: `${CLAUDE_CALLBACK}?code=abc&state=s1&iss=x` };
    },
    ...overrides,
  } as unknown as OAuthHelpers;
  return { provider, calls };
}

function limiter(allow = true) {
  const keys: string[] = [];
  return {
    keys,
    limit: async ({ key }: { key: string }) => {
      keys.push(key);
      return { success: allow };
    },
  };
}

const authorizeUrl = (params: Record<string, string> = {}) => {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: CLAUDE_CLIENT,
    redirect_uri: CLAUDE_CALLBACK,
    state: "s1",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
    scope: "garmin:read",
    ...params,
  });
  return `https://garmin-mcp.example.workers.dev/authorize?${q}`;
};

const post = (passphrase: string, params?: Record<string, string>, contentType = "application/x-www-form-urlencoded") =>
  new Request(authorizeUrl(params), { method: "POST", headers: { "Content-Type": contentType }, body: new URLSearchParams({ passphrase }).toString() });

function env(over: Partial<AuthorizeEnv> = {}) {
  const { provider, calls } = fakeProvider();
  const lim = limiter();
  return { calls, lim, env: { OAUTH_PROVIDER: provider, OWNER_PASSPHRASE: PASSPHRASE, AUTH_LIMITER: lim, ...over } satisfies AuthorizeEnv };
}

describe("GET /authorize", () => {
  it("shows the form with the client, its destination, and hardened headers", async () => {
    const { env: e, calls, lim } = env();
    const res = await handleAuthorize(new Request(authorizeUrl()), e);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('type="password"');
    expect(html).toContain("<strong>claude.ai</strong>");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&#60;script&#62;");
    expect(html).not.toContain(PASSPHRASE);
    const csp = res.headers.get("Content-Security-Policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    // The hand-back may redirect on to an origin we cannot list, so the form is not pinned.
    expect(csp).not.toContain("form-action");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(calls.complete).toEqual([]);
    expect(lim.keys).toEqual([]);
  });

  it("posts back to the same URL, escaped", async () => {
    const res = await handleAuthorize(new Request(authorizeUrl({ state: '"><img src=x>' })), env().env);
    const html = await res.text();
    expect(html).not.toContain('"><img');
    expect(html).toMatch(/action="\/authorize\?response_type=code&#38;client_id=/);
  });

  it("warns when access goes to an app on this computer", async () => {
    const res = await handleAuthorize(new Request(authorizeUrl({ redirect_uri: "http://localhost:3118/callback" })), env().env);
    const html = await res.text();
    expect(html).toContain("an app on this computer");
  });

  it("refuses unknown clients and destinations before looking anything up", async () => {
    const attempts: Array<Record<string, string>> = [
      { client_id: "https://evil.example/client.json" },
      { client_id: "dcr-client-id" },
      { redirect_uri: "https://evil.example/cb" },
      { redirect_uri: "http://localhost:3118/steal" },
    ];
    for (const params of attempts) {
      const { env: e, calls } = env();
      const res = await handleAuthorize(new Request(authorizeUrl(params)), e);
      expect(res.status, JSON.stringify(params)).toBe(403);
      expect(calls.parse).toBe(0);
      const html = await res.text();
      expect(html).not.toContain('type="password"');
      if (params.client_id) expect(html).toContain(params.client_id);
    }
  });

  it("accepts a registered client id only when registration is enabled", async () => {
    const res = await handleAuthorize(new Request(authorizeUrl({ client_id: "dcr-client-id" })), env({ ALLOW_DCR: "true" }).env);
    expect(res.status).toBe(200);
  });

  it("fails closed without a strong passphrase", async () => {
    for (const weak of [undefined, "", "short", "fifteen-chars-x", `   ${"x".repeat(15)}   `]) {
      const { env: e, calls } = env({ OWNER_PASSPHRASE: weak });
      const res = await handleAuthorize(post(weak ?? ""), e);
      expect(res.status, String(weak)).toBe(503);
      expect(calls.complete).toEqual([]);
    }
  });

  it("renders library errors locally unless a validated redirect exists", async () => {
    const res = await handleAuthorize(new Request(authorizeUrl({ response_type: "token" })), env().env);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Only code is supported.");

    const redirecting = fakeProvider({
      parseAuthRequest: async () => {
        throw Object.assign(new AuthorizationError("invalid_scope", { description: "x", redirectUri: CLAUDE_CALLBACK, state: "s1" }), {});
      },
    });
    const r2 = await handleAuthorize(new Request(authorizeUrl()), { OAUTH_PROVIDER: redirecting.provider, OWNER_PASSPHRASE: PASSPHRASE, AUTH_LIMITER: limiter() });
    expect(r2.status).toBe(302);
    expect(r2.headers.get("Location")).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?/);

    const cimdDown = fakeProvider({
      parseAuthRequest: async () => {
        throw Object.create(CimdFetchError.prototype);
      },
    });
    const r3 = await handleAuthorize(new Request(authorizeUrl()), { OAUTH_PROVIDER: cimdDown.provider, OWNER_PASSPHRASE: PASSPHRASE, AUTH_LIMITER: limiter() });
    expect(r3.status).toBe(502);
  });

  it("rejects other methods", async () => {
    expect((await handleAuthorize(new Request(authorizeUrl(), { method: "DELETE" }), env().env)).status).toBe(405);
  });
});

describe("POST /authorize", () => {
  it("completes the authorization for the owner with the right passphrase", async () => {
    const { env: e, calls, lim } = env();
    const res = await handleAuthorize(post(PASSPHRASE), e);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toContain(`${CLAUDE_CALLBACK}?code=abc`);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(calls.complete).toHaveLength(1);
    expect(calls.complete[0]).toMatchObject({ userId: "owner", scope: ["garmin:read"], props: { userId: "owner", pv: await passphraseFingerprint(PASSPHRASE) }, request: { clientId: CLAUDE_CLIENT, redirectUri: CLAUDE_CALLBACK } });
    expect(lim.keys).toEqual(["passphrase:unknown"]);
  });

  it("tolerates surrounding whitespace and Unicode normalisation differences", async () => {
    const composed = "пароль-для-гарміна-é"; // é as one code point
    const decomposed = "пароль-для-гарміна-é"; // e + combining accent
    const { env: e, calls } = env({ OWNER_PASSPHRASE: `${composed}\n` });
    expect((await handleAuthorize(post(`  ${decomposed} `), e)).status).toBe(302);
    expect(calls.complete).toHaveLength(1);
  });

  it("rejects a wrong passphrase and stores nothing", async () => {
    for (const wrong of ["", "wrong", `${PASSPHRASE}x`, PASSPHRASE.slice(0, -1), PASSPHRASE.toUpperCase()]) {
      const { env: e, calls } = env();
      const res = await handleAuthorize(post(wrong), e);
      expect(res.status, wrong).toBe(401);
      const html = await res.text();
      expect(html).toContain("That passphrase is not right.");
      expect(html).not.toContain(PASSPHRASE);
      expect(calls.complete).toEqual([]);
    }
  });

  it("counts every attempt and stops when the limit is hit, even with the right passphrase", async () => {
    const { provider, calls } = fakeProvider();
    const blocked = limiter(false);
    const res = await handleAuthorize(post(PASSPHRASE), { OAUTH_PROVIDER: provider, OWNER_PASSPHRASE: PASSPHRASE, AUTH_LIMITER: blocked });
    expect(res.status).toBe(429);
    expect(blocked.keys).toEqual(["passphrase:unknown"]);
    expect(calls.parse).toBe(0);
    expect(calls.complete).toEqual([]);
  });

  it("limits each caller address separately, so a stranger cannot lock the owner out", async () => {
    const { env: e, lim } = env();
    const from = (ip: string) => {
      const request = post("wrong");
      request.headers.set("CF-Connecting-IP", ip);
      return request;
    };
    await handleAuthorize(from("203.0.113.9"), e);
    await handleAuthorize(from("198.51.100.7"), e);
    expect(lim.keys).toEqual(["passphrase:203.0.113.9", "passphrase:198.51.100.7"]);
  });

  it("counts an IPv6 caller by its /64, however the address is written", async () => {
    const key = (ip: string) => limiterKey("passphrase", new Request("https://x.example/", { headers: { "CF-Connecting-IP": ip } }));
    expect(key("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(key("2001:DB8:1:2::1"));
    expect(key("2001:db8:1:2::1")).not.toBe(key("2001:db8:1:3::1"));
    expect(key("2001:db8::1")).toBe("passphrase:2001:db8:0:0::/64");
    expect(key("2001:0db8:0001:0002::1")).toBe(key("2001:db8:1:2::1"));
    expect(key("203.0.113.9")).toBe("passphrase:203.0.113.9");
    expect(key("::ffff:203.0.113.9")).not.toBe(key("::ffff:198.51.100.7"));
  });

  it("stops reading a streamed form as soon as it is too large", async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024).fill(97));
      },
    });
    const request = new Request("https://x.example/", { method: "POST", body: endless, duplex: "half" } as RequestInit);
    expect(await readTextCapped(request, 4096)).toBeNull();
    expect(pulled).toBeLessThan(10);
    expect(await readTextCapped(new Request("https://x.example/", { method: "POST", body: "passphrase=é" }), 4096)).toBe("passphrase=é");
  });

  it("refuses an oversized form before reading it or counting an attempt", async () => {
    const { env: e, lim, calls } = env();
    const big = new Request(authorizeUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `passphrase=${"x".repeat(5000)}`,
    });
    expect((await handleAuthorize(big, e)).status).toBe(413);
    expect(calls.complete).toEqual([]);
    expect(lim.keys).toHaveLength(1); // its size was not declared, so it had to be read
    const declared = post(PASSPHRASE);
    declared.headers.set("Content-Length", "999999");
    expect((await handleAuthorize(declared, e)).status).toBe(413);
    expect(calls.complete).toEqual([]);
  });

  it("fingerprints the passphrase the way the form compares it", async () => {
    const a = await passphraseFingerprint(PASSPHRASE);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(await passphraseFingerprint(`  ${PASSPHRASE}\n`)).toBe(a);
    expect(await passphraseFingerprint(`${PASSPHRASE}x`)).not.toBe(a);
  });

  it("fails closed when the rate limiter is not bound", async () => {
    const { provider, calls } = fakeProvider();
    const res = await handleAuthorize(post(PASSPHRASE), { OAUTH_PROVIDER: provider, OWNER_PASSPHRASE: PASSPHRASE });
    expect(res.status).toBe(503);
    expect(calls.complete).toEqual([]);
  });

  it("applies the client and destination policy to posts too", async () => {
    const { env: e, calls, lim } = env();
    expect((await handleAuthorize(post(PASSPHRASE, { redirect_uri: "https://evil.example/cb" }), e)).status).toBe(403);
    expect((await handleAuthorize(post(PASSPHRASE, { client_id: "https://evil.example/c.json" }), e)).status).toBe(403);
    expect(calls.complete).toEqual([]);
    expect(lim.keys).toEqual([]);
  });

  it("ignores OAuth parameters smuggled into the form body", async () => {
    const { env: e, calls } = env();
    const body = new URLSearchParams({ passphrase: PASSPHRASE, redirect_uri: "https://evil.example/cb", client_id: "https://evil.example/c.json" });
    const res = await handleAuthorize(new Request(authorizeUrl(), { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString() }), e);
    expect(res.status).toBe(302);
    expect(calls.complete[0]).toMatchObject({ request: { clientId: CLAUDE_CLIENT, redirectUri: CLAUDE_CALLBACK } });
  });

  it("only accepts a plain form post", async () => {
    const { env: e, calls } = env();
    expect((await handleAuthorize(post(PASSPHRASE, undefined, "application/json"), e)).status).toBe(415);
    expect(calls.complete).toEqual([]);
  });

  it("re-checks the values the library resolved", async () => {
    const swapped = fakeProvider({
      parseAuthRequest: async () => ({ responseType: "code", clientId: CLAUDE_CLIENT, redirectUri: "https://evil.example/cb", scope: [], state: "" }),
    });
    const res = await handleAuthorize(post(PASSPHRASE), { OAUTH_PROVIDER: swapped.provider, OWNER_PASSPHRASE: PASSPHRASE, AUTH_LIMITER: limiter() });
    expect(res.status).toBe(403);
    expect(swapped.calls.complete).toEqual([]);
  });
});
