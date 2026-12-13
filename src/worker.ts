/**
 * Cloudflare Workers entry: OAuth 2.1 in front, the MCP endpoint behind it.
 * Everything Cloudflare-specific lives in this file.
 */
import { OAuthError, OAuthProvider, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import {
  handleAuthorize,
  limiterKey,
  OWNER_USER_ID,
  passphraseConfigured,
  passphraseFingerprint,
  readTextCapped,
  SCOPE,
  staticTokenMatches,
  type RateLimiter,
} from "./auth/authorize.js";
import { isAllowedClientId, isAllowedRedirectUri, parseHostList } from "./auth/policy.js";
import { GarminClient } from "./garmin/client.js";
import { TokenProvider } from "./garmin/token.js";
import { handleMcpRequest } from "./mcp/http.js";
import { encryptedCache, kvStore } from "./platform/store.js";
import { HealthService } from "./service.js";

export interface Env {
  // Secrets
  GARMIN_API_KEY: string;
  OWNER_PASSPHRASE: string;
  /** Optional. When set (32+ characters), `Authorization: Bearer <this>` is accepted as well as OAuth. */
  MCP_STATIC_TOKEN?: string;
  // Bindings
  OAUTH_KV: KVNamespace;
  CACHE: KVNamespace;
  AUTH_LIMITER: RateLimiter;
  // Plain settings
  TIMEZONE?: string;
  TRIMP_SEX?: string;
  GARMIN_KEY_EXPIRES?: string;
  ALLOWED_CLIENT_HOSTS?: string;
  ALLOW_DCR?: string;
  /** Pin the public origin (e.g. a custom domain). Requests for any other origin get a 404. */
  PUBLIC_URL?: string;
  /** Tests only: point the Garmin client at a mock. */
  GARMIN_BASE_URL?: string;
  // Injected by the OAuth provider
  OAUTH_PROVIDER: OAuthHelpers;
}

const DAY = 24 * 60 * 60;
const MCP_PATH = "/mcp";
const TOKEN_PATH = "/oauth/token";
const REGISTER_PATH = "/oauth/register";
const STATIC_TOKEN_PV = "static-token";
const MAX_TOKEN_BODY_BYTES = 16 * 1024;

const PLAIN_HEADERS = {
  "Content-Type": "text/plain; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex",
};

const plain = (status: number, text: string, headers: Record<string, string> = {}) =>
  new Response(`${text}\n`, { status, headers: { ...PLAIN_HEADERS, ...headers } });

const oauthError = (status: number, error: string, description: string) =>
  new Response(JSON.stringify({ error, error_description: description }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

/** A setting the owner got wrong. Reported in plain words instead of an opaque 500. */
class ConfigError extends Error {}

function timeZone(env: Env): string {
  const zone = env.TIMEZONE?.trim() || "Europe/Madrid";
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
  } catch {
    // The value is not echoed: a secret pasted into the wrong setting would be shown to the client.
    throw new ConfigError("TIMEZONE is not an IANA time zone name such as Europe/Madrid.");
  }
  return zone;
}

function createService(env: Env): HealthService {
  if (!env.GARMIN_API_KEY?.trim()) throw new ConfigError("GARMIN_API_KEY is missing. Run: npx wrangler secret put GARMIN_API_KEY");
  const zone = timeZone(env);
  const cache = encryptedCache(kvStore(env.CACHE), env.GARMIN_API_KEY);
  const tokens = new TokenProvider({ apiKey: env.GARMIN_API_KEY, store: cache, baseUrl: env.GARMIN_BASE_URL || undefined });
  return new HealthService({
    client: new GarminClient({ tokens }),
    tokens,
    cache,
    timeZone: zone,
    sex: env.TRIMP_SEX === "female" ? "female" : "male",
    keyExpires: env.GARMIN_KEY_EXPIRES,
  });
}

/**
 * Does this grant belong to the passphrase that is configured now? `null` when no usable
 * passphrase is configured at all: that is a broken deployment, not a reason to sign anyone out.
 */
async function grantIsCurrent(props: unknown, env: Env): Promise<boolean | null> {
  if (!passphraseConfigured(env.OWNER_PASSPHRASE)) return null;
  return (props as { pv?: unknown } | null | undefined)?.pv === (await passphraseFingerprint(env.OWNER_PASSPHRASE));
}

function buildProvider(origin: string, env: Env): OAuthProvider<Env> {
  const dcr = env.ALLOW_DCR === "true";
  const allowedHosts = parseHostList(env.ALLOWED_CLIENT_HOSTS);
  const resource = `${origin}${MCP_PATH}`;

  return new OAuthProvider<Env>({
    apiRoute: MCP_PATH,
    apiHandler: {
      // Reached only with a valid access token for this resource.
      async fetch(request, env, ctx) {
        if ((ctx.props as { pv?: unknown } | undefined)?.pv !== STATIC_TOKEN_PV) {
          const current = await grantIsCurrent(ctx.props, env);
          if (current === null) return plain(503, "Server not configured: OWNER_PASSPHRASE is missing or too short.");
          if (!current) {
            // The passphrase changed since this connection was made: end the grant now. (A
            // refresh would end it too, see `tokenExchangeCallback`.)
            const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
            if (bearer) {
              ctx.waitUntil(
                env.OAUTH_PROVIDER.unwrapToken(bearer)
                  .then((token) => (token ? env.OAUTH_PROVIDER.revokeGrant(token.grantId, OWNER_USER_ID) : undefined))
                  .catch(() => {}),
              );
            }
            return plain(401, "This connection was made with an earlier passphrase. Connect again.", {
              "WWW-Authenticate": `Bearer realm="OAuth", resource_metadata="${origin}/.well-known/oauth-protected-resource${MCP_PATH}", error="invalid_token", error_description="The owner passphrase changed; connect again."`,
            });
          }
        }
        let service: HealthService;
        try {
          service = createService(env);
        } catch (error) {
          if (error instanceof ConfigError) return plain(503, `Server not configured: ${error.message}`);
          throw error;
        }
        return handleMcpRequest(request, service);
      },
    },
    defaultHandler: {
      async fetch(request, env) {
        const { pathname } = new URL(request.url);
        if (pathname === "/authorize") return handleAuthorize(request, env);
        if (pathname === "/") return plain(200, "garmin-mcp: a private, single-user MCP server.");
        if (pathname === "/robots.txt") return plain(200, "User-agent: *\nDisallow: /");
        return plain(404, "Not found");
      },
    },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: TOKEN_PATH,
    scopesSupported: [SCOPE],
    requiredScopes: [SCOPE],
    resourceMetadata: {
      resource,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      resource_name: "Garmin (personal)",
    },

    // Clients identify themselves with a metadata document (CIMD); nothing is registered or
    // stored for them. A last-good copy is kept only for allowed hosts, for a week, so an outage
    // of the client's document does not stop the hourly token refresh.
    clientIdMetadataDocumentEnabled: true,
    clientIdMetadataDocumentFallback: {
      maxAgeSeconds: 7 * DAY,
      eligible: (clientId) => isAllowedClientId(clientId, allowedHosts, false),
    },

    // Dynamic registration lets anyone write to storage, so it is off unless asked for.
    clientRegistrationEndpoint: dcr ? REGISTER_PATH : undefined,
    clientRegistrationCallback: ({ clientMetadata }) => {
      const uris = clientMetadata.redirect_uris;
      if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u) => typeof u === "string" && isAllowedRedirectUri(u))) {
        return { code: "invalid_redirect_uri", description: "Only Claude's callback and loopback redirect URIs are accepted.", status: 403 };
      }
    },

    // Optional static bearer token, for clients configured with a request header instead of
    // OAuth. Consulted only for a token that is not one of ours.
    resolveExternalToken: async ({ token, env }) =>
      (await staticTokenMatches(token, env.MCP_STATIC_TOKEN))
        ? { props: { userId: OWNER_USER_ID, pv: STATIC_TOKEN_PV }, audience: resource }
        : null,

    // Runs on every code exchange and refresh. A grant made with an earlier passphrase ends
    // here: `invalid_grant` makes the library revoke it.
    tokenExchangeCallback: async ({ props, env }) => {
      const current = await grantIsCurrent(props, env);
      if (current === null) {
        throw new OAuthError("temporarily_unavailable", { description: "The server's owner passphrase is not configured.", statusCode: 503 });
      }
      if (!current) throw new OAuthError("invalid_grant", { description: "The owner passphrase changed; connect again." });
    },

    // Access tokens are short-lived. The refresh token's life slides, so a connection that is
    // used at least once every 90 days never asks for the passphrase again.
    accessTokenTTL: 60 * 60,
    refreshTokenTTL: 90 * DAY,
    refreshTokenIdleTTL: 90 * DAY,
  });
}

/**
 * Checks that run before the OAuth library sees a request. The library looks a client up, which
 * for a URL client id means fetching that URL, before it checks anything else. So the same
 * allowlist the consent page applies is applied here first: no unknown host is ever fetched.
 * Returns a response to send, a replacement request (its body was consumed), or null.
 */
async function guard(request: Request, env: Env, pathname: string): Promise<Response | Request | null> {
  if (request.method !== "POST") return null;

  if (pathname === REGISTER_PATH && env.ALLOW_DCR === "true") {
    if (!env.AUTH_LIMITER) return oauthError(503, "temporarily_unavailable", "The rate limiter binding is missing.");
    const { success } = await env.AUTH_LIMITER.limit({ key: limiterKey("register", request) });
    return success ? null : oauthError(429, "slow_down", "Too many registrations. Wait a minute.");
  }

  if (pathname === TOKEN_PATH) {
    const body = await readTextCapped(request, MAX_TOKEN_BODY_BYTES);
    if (body === null) return oauthError(413, "invalid_request", "Request too large.");
    const form = new URLSearchParams(body);
    // Only public clients are served. A client assertion would make the library take the client
    // id from the assertion's unverified issuer and fetch it.
    if (form.has("client_assertion") || form.has("client_assertion_type")) {
      return oauthError(401, "invalid_client", "Client assertions are not accepted.");
    }
    const ids = form.getAll("client_id");
    const basic = /^Basic\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
    if (basic) {
      try {
        ids.push(decodeURIComponent(atob(basic[1]!).split(":")[0] ?? ""));
      } catch {
        return oauthError(401, "invalid_client", "Malformed client credentials.");
      }
    }
    const allowedHosts = parseHostList(env.ALLOWED_CLIENT_HOSTS);
    const allowRegistered = env.ALLOW_DCR === "true";
    if (ids.length === 0 || ids.some((id) => !isAllowedClientId(id, allowedHosts, allowRegistered))) {
      return oauthError(401, "invalid_client", "This client is not allowed.");
    }
    // The body has been read; hand the library an equivalent request.
    return new Request(request.url, { method: "POST", headers: request.headers, body });
  }
  return null;
}

const providers = new Map<string, OAuthProvider<Env>>();

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (env.PUBLIC_URL?.trim()) {
      let pinned: string;
      try {
        pinned = new URL(env.PUBLIC_URL.trim()).origin;
      } catch {
        return plain(503, "Server not configured: PUBLIC_URL is not a URL such as https://garmin.example.com");
      }
      if (url.origin !== pinned) return plain(404, "Not found");
    }

    const checked = await guard(request, env, url.pathname);
    if (checked instanceof Response) return checked;
    if (checked) request = checked;

    const cacheKey = `${url.origin}|${env.ALLOW_DCR ?? ""}|${env.ALLOWED_CLIENT_HOSTS ?? ""}`;
    let provider = providers.get(cacheKey);
    if (!provider) {
      provider = buildProvider(url.origin, env);
      providers.set(cacheKey, provider);
    }
    return provider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
