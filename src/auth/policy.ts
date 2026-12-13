/**
 * Who may ask for access, checked before anything else happens.
 *
 * The server has one user and is meant for one family of clients (Claude). Narrowing the OAuth
 * surface to exactly that removes whole classes of abuse: no arbitrary client can start a flow,
 * no metadata document is fetched from an unknown host, and tokens can only ever be delivered to
 * Claude's own callback or to an app on the owner's machine.
 */

/** Hosted Claude (web, desktop, mobile, Cowork, scheduled tasks) receives the code here. */
const HOSTED_REDIRECT_URIS = new Set(["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"]);

/** Claude Code listens on an ephemeral loopback port (RFC 8252). */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);
const LOOPBACK_PATH = "/callback";

export const DEFAULT_CLIENT_HOSTS = ["claude.ai", "claude.com", "anthropic.com"];

export function isAllowedRedirectUri(value: string | null | undefined): boolean {
  if (!value) return false;
  if (HOSTED_REDIRECT_URIS.has(value)) return true;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "http:" &&
    LOOPBACK_HOSTS.has(url.hostname) &&
    url.pathname === LOOPBACK_PATH &&
    url.username === "" &&
    url.password === "" &&
    url.hash === ""
  );
}

export function parseHostList(value: string | undefined): string[] {
  const hosts = (value ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => /^[a-z0-9.-]+$/.test(h));
  return hosts.length > 0 ? hosts : DEFAULT_CLIENT_HOSTS;
}

/**
 * A Client ID Metadata Document client is identified by an https URL on a domain it controls.
 * Only clients published on an allowed domain (or a subdomain of one) are accepted.
 */
export function isAllowedClientId(clientId: string | null | undefined, allowedHosts: readonly string[], allowRegistered: boolean): boolean {
  if (!clientId) return false;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    // Not a URL: an id issued by dynamic registration, which is off unless explicitly enabled.
    return allowRegistered;
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  return allowedHosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}
