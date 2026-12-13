export type GarminErrorKind =
  | "key_invalid" // 401 from the token endpoint, or a data call still 401 after a fresh token
  | "forbidden" // 403: blocked egress, a revoked program, or a path off the allowlist
  | "bad_request" // 400: almost always a date range that is too long
  | "not_found"
  | "rate_limited"
  | "upstream" // 5xx
  | "network" // DNS, TLS, timeout
  | "budget" // this invocation already made as many Garmin calls as it is allowed
  | "unexpected"; // a response we cannot read (e.g. the token endpoint did not return a JWT)

const ADVICE: Record<GarminErrorKind, string> = {
  key_invalid:
    "Garmin rejected the Personal API key: it has expired, was deleted, or was mistyped. Create a new key at " +
    "https://connect.garmin.com/app/settings/personalApiToken and run `npx wrangler secret put GARMIN_API_KEY`.",
  forbidden:
    "Garmin answered 403. Either this server's network is blocked by Garmin, or the endpoint is not part of the Personal API.",
  bad_request: "Garmin answered 400, which it does (with no message) when a date range is too long or a parameter is invalid.",
  not_found: "Garmin answered 404: this path is not on the Personal API allowlist, or the item does not exist.",
  rate_limited: "Garmin is rate limiting this key. Wait a few minutes before trying again.",
  upstream: "Garmin's API failed (5xx). This is usually temporary; try again in a minute.",
  budget: "This request needs more Garmin calls than one invocation may make. Ask for a shorter date range.",
  network: "Could not reach Garmin's API (network error or timeout).",
  unexpected: "Garmin answered in a form this server does not understand. The API may have changed.",
};

/**
 * Every failure talking to Garmin. `message` is written for the person reading the tool result
 * and never contains a token, a key, or a response body.
 */
export class GarminError extends Error {
  override readonly name = "GarminError";

  constructor(
    readonly kind: GarminErrorKind,
    /** Path only, never the query string or host. */
    readonly path: string,
    readonly status?: number,
  ) {
    super(`${ADVICE[kind]} (${status ?? "no status"} on ${path})`);
  }
}

export function kindForStatus(status: number): GarminErrorKind {
  if (status === 400) return "bad_request";
  if (status === 401) return "key_invalid";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "upstream";
  return "unexpected";
}
