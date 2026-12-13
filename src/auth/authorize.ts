/**
 * The authorization endpoint: a single page that asks the owner for a passphrase.
 *
 * It keeps no state between showing the form and receiving it. The OAuth request stays in the
 * URL, is validated by the OAuth library on both the GET and the POST, and nothing is written
 * to storage until the passphrase has been accepted. An anonymous visitor therefore cannot make
 * this endpoint store anything, however many requests they send.
 */
import { AuthorizationError, CimdFetchError, type ConsentDescription, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { isAllowedClientId, isAllowedRedirectUri, parseHostList } from "./policy.js";

export const OWNER_USER_ID = "owner";
export const SCOPE = "garmin:read";
/** A passphrase shorter than this is refused outright: the form would be guessable. */
export const MIN_PASSPHRASE_LENGTH = 16;

export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface AuthorizeEnv {
  OAUTH_PROVIDER: OAuthHelpers;
  OWNER_PASSPHRASE?: string;
  AUTH_LIMITER?: RateLimiter;
  ALLOWED_CLIENT_HOSTS?: string;
  ALLOW_DCR?: string;
}

/** The form carries one short field; anything bigger is not from this page. */
const MAX_FORM_BYTES = 4096;

/**
 * Reads a request body as text, giving up as soon as it passes `maxBytes`: a body sent without a
 * Content-Length must not be buffered whole before it is measured. Returns null when too large.
 */
export async function readTextCapped(request: Request, maxBytes: number): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** True when a usable owner passphrase is configured. */
export const passphraseConfigured = (passphrase: string | undefined) => normalize(passphrase ?? "").length >= MIN_PASSPHRASE_LENGTH;

/**
 * A short fingerprint of the passphrase, kept in every grant's encrypted properties (never in
 * its readable metadata: a fast hash of a human-chosen passphrase could be guessed offline). A
 * grant carrying a different one is refused: changing the passphrase signs every connection out.
 */
export async function passphraseFingerprint(passphrase: string | undefined): Promise<string> {
  const data = new TextEncoder().encode(`garmin-mcp passphrase v1\0${normalize(passphrase ?? "")}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * One bucket per caller, so a stranger's wrong guesses cannot lock the owner out. An IPv6 caller
 * is counted by its /64: one subscriber holds a whole /64 and could otherwise use a new address
 * for every guess.
 */
export function limiterKey(purpose: string, request: Request): string {
  const ip = (request.headers.get("cf-connecting-ip") ?? "unknown").toLowerCase();
  // IPv4, including an IPv4 address written inside an IPv6 one: the whole address.
  if (!ip.includes(":") || ip.includes(".")) return `${purpose}:${ip}`;
  // Expand `::` (the zero groups left out) far enough to read the first four groups.
  const [head = "", tail] = ip.split("::");
  const groups = head.split(":").filter(Boolean).map((g) => g.replace(/^0+(?=.)/, ""));
  if (tail !== undefined) {
    const after = tail.split(":").filter(Boolean);
    while (groups.length + after.length < 8) groups.push("0");
    groups.push(...after);
  }
  return `${purpose}:${groups.slice(0, 4).join(":")}::/64`;
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function normalize(value: string): string {
  return value.normalize("NFKC").trim();
}

/** A static bearer token shorter than this is ignored: it would be guessable. */
export const MIN_STATIC_TOKEN_LENGTH = 32;

/**
 * The optional second way in: a fixed bearer token the owner sets as a secret and enters in the
 * client as a request header. Off unless a long enough token is configured.
 */
export async function staticTokenMatches(presented: string, configured: string | undefined): Promise<boolean> {
  const expected = (configured ?? "").trim();
  if (expected.length < MIN_STATIC_TOKEN_LENGTH || presented.length === 0) return false;
  return constantTimeEqual(presented, expected);
}

/** Compares two strings without leaking, through timing, where or whether they differ in length. */
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const key = (await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"])) as CryptoKey;
  const [x, y] = await Promise.all([
    crypto.subtle.sign("HMAC", key, encoder.encode(a)),
    crypto.subtle.sign("HMAC", key, encoder.encode(b)),
  ]);
  const xs = new Uint8Array(x);
  const ys = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < xs.length; i++) diff |= xs[i]! ^ ys[i]!;
  return diff === 0;
}

function securityHeaders(): Headers {
  // No `form-action`: Chrome applies it to every redirect that follows the form post, and the
  // client's callback may hand on to another origin or to an app link we cannot list. The page
  // has no script and no markup from the request, so there is nothing for it to stop.
  return new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
}

const STYLE = `
:root{color-scheme:light dark}
body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:Canvas;color:CanvasText}
main{width:min(26rem,calc(100vw - 2.5rem))}
h1{font-size:1.25rem;margin:0 0 .75rem}
p{margin:.5rem 0}
.facts{border:1px solid color-mix(in srgb,CanvasText 20%,transparent);border-radius:.5rem;padding:.75rem 1rem;margin:1rem 0;font-size:.9375rem}
.warn{border-left:3px solid #c2410c;padding-left:.75rem}
.error{color:#b91c1c;font-weight:600}
@media (prefers-color-scheme:dark){.error{color:#fca5a5}}
label{display:block;font-weight:600;margin:1rem 0 .375rem}
input{font:inherit;width:100%;box-sizing:border-box;padding:.625rem .75rem;border:1px solid color-mix(in srgb,CanvasText 35%,transparent);border-radius:.5rem;background:Canvas;color:CanvasText}
button{font:inherit;font-weight:600;margin-top:1rem;width:100%;padding:.625rem .75rem;border:0;border-radius:.5rem;background:#1d4ed8;color:#fff;cursor:pointer}
button:focus-visible,input:focus-visible{outline:3px solid #60a5fa;outline-offset:2px}
small{opacity:.75}
`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
<main>${body}</main>
</html>`;
}

function messagePage(status: number, title: string, message: string): Response {
  return new Response(page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`), {
    status,
    headers: securityHeaders(),
  });
}

function formPage(details: ConsentDescription, action: string, status: number, error?: string): Response {
  const publisher = details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified.";
  const loopback = details.redirectIsLoopback
    ? `<p class="warn"><strong>This sends access to an app on this computer.</strong> Continue only if you just started connecting from it.</p>`
    : "";
  const body = `
<h1>Connect ${escapeHtml(details.clientName)} to your Garmin data?</h1>
<div class="facts">
  <p>${publisher}</p>
  <p>Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
  <p>It will be able to <strong>read</strong> your Garmin health and activity data. It cannot change anything.</p>
</div>
${loopback}
<p class="warn">Continue only if <strong>you</strong> started this connection a moment ago. If a link brought you here unexpectedly, close this page.</p>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
<form method="post" action="${escapeHtml(action)}">
  <label for="passphrase">Owner passphrase</label>
  <input id="passphrase" name="passphrase" type="password" autocomplete="current-password" required autofocus>
  <button type="submit">Allow access</button>
</form>
<p><small>garmin-mcp, a private single-user server.</small></p>`;
  return new Response(page("Connect to Garmin data", body), {
    status,
    headers: securityHeaders(),
  });
}

export async function handleAuthorize(request: Request, env: AuthorizeEnv): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }

  const passphrase = normalize(env.OWNER_PASSPHRASE ?? "");
  if (!passphraseConfigured(env.OWNER_PASSPHRASE)) {
    return messagePage(
      503,
      "Server not configured",
      `The owner passphrase is missing or shorter than ${MIN_PASSPHRASE_LENGTH} characters. Set it with: npx wrangler secret put OWNER_PASSPHRASE`,
    );
  }

  // Policy first, on the raw parameters, so an unknown client never causes a fetch or a lookup.
  const url = new URL(request.url);
  const allowedHosts = parseHostList(env.ALLOWED_CLIENT_HOSTS);
  const allowRegistered = env.ALLOW_DCR === "true";
  const clientId = url.searchParams.get("client_id");
  if (!isAllowedClientId(clientId, allowedHosts, allowRegistered)) {
    return messagePage(
      403,
      "App not allowed",
      `This server only connects to apps published on: ${allowedHosts.join(", ")}. This one identified itself as "${(clientId ?? "").slice(0, 200)}". ` +
        "To allow its domain, add it to ALLOWED_CLIENT_HOSTS in wrangler.jsonc and deploy.",
    );
  }
  if (!isAllowedRedirectUri(url.searchParams.get("redirect_uri"))) {
    return messagePage(403, "Destination not allowed", "This server only sends access to Claude or to an app on your own computer.");
  }

  // Read the form before the request is handed on. Every well-formed attempt counts against the
  // limit, right or wrong, so the limiter cannot be used as an oracle.
  let submitted: string | null = null;
  if (request.method === "POST") {
    if (!env.AUTH_LIMITER) return messagePage(503, "Server not configured", "The rate limiter binding is missing.");
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
      return messagePage(415, "Unsupported form", "Submit the form from this page.");
    }
    if (Number(request.headers.get("content-length") ?? 0) > MAX_FORM_BYTES) return messagePage(413, "Form too large", "Submit the form from this page.");
    const { success } = await env.AUTH_LIMITER.limit({ key: limiterKey("passphrase", request) });
    if (!success) return messagePage(429, "Too many attempts", "Wait a minute, then start connecting again.");
    const body = await readTextCapped(request, MAX_FORM_BYTES);
    if (body === null) return messagePage(413, "Form too large", "Submit the form from this page.");
    submitted = normalize(new URLSearchParams(body).get("passphrase") ?? "");
  }

  try {
    // The OAuth request is always the one in the URL, validated afresh by the library.
    const oauthRequest = await env.OAUTH_PROVIDER.parseAuthRequest(new Request(url, { method: "GET" }));
    // The same policy again, on the values the library resolved.
    if (!isAllowedClientId(oauthRequest.clientId, allowedHosts, allowRegistered) || !isAllowedRedirectUri(oauthRequest.redirectUri)) {
      return messagePage(403, "App not allowed", "This app or its destination is not allowed.");
    }
    const details = await env.OAUTH_PROVIDER.describeConsent(oauthRequest);
    const action = `${url.pathname}${url.search}`;

    if (submitted === null) return formPage(details, action, 200);
    if (!(await constantTimeEqual(submitted, passphrase))) {
      return formPage(details, action, 401, "That passphrase is not right.");
    }

    const pv = await passphraseFingerprint(passphrase);
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: oauthRequest,
      userId: OWNER_USER_ID,
      metadata: { client: details.clientName },
      scope: [SCOPE],
      props: { userId: OWNER_USER_ID, pv },
    });
    return new Response(null, { status: 302, headers: { Location: redirectTo, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo && isAllowedRedirectUri(error.redirectUri)) {
      return new Response(null, { status: 302, headers: { Location: error.redirectTo, "Cache-Control": "no-store" } });
    }
    if (error instanceof AuthorizationError) return messagePage(400, "Request not valid", error.description);
    if (error instanceof CimdFetchError) return messagePage(502, "App could not be verified", "The app's published details could not be fetched. Try again.");
    throw error;
  }
}
