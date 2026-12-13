import { GarminError, kindForStatus } from "./errors.js";
import type { TokenProvider } from "./token.js";

export type Query = Record<string, string | number | boolean | undefined>;

export interface GarminClientOptions {
  tokens: TokenProvider;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Most Garmin calls one client (one MCP request) may make. Cloudflare's free plan allows 50
   * subrequests per invocation; the default leaves room for the token exchange and retries.
   */
  maxRequests?: number;
  /** Pause between consecutive calls. Garmin publishes no rate limits, so we stay gentle. */
  spacingMs?: number;
  timeoutMs?: number;
}

const RETRY_DELAY_MS = 400;

/**
 * Read-only HTTP access to the Garmin Connect Personal API.
 *
 * Calls are serialised and spaced; a 401 triggers one fresh token exchange; a network failure or
 * 5xx is retried once; a 429 is never retried. After a failure that the next call would only
 * repeat (rate limit, rejected key) the client stops calling Garmin altogether.
 */
export class GarminClient {
  private readonly tokens: TokenProvider;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRequests: number;
  private readonly spacingMs: number;
  private readonly timeoutMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  private made = 0;
  private stopped: GarminError | null = null;

  constructor(options: GarminClientOptions) {
    this.tokens = options.tokens;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.maxRequests = options.maxRequests ?? 40;
    this.spacingMs = options.spacingMs ?? 75;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  /** Garmin calls made so far by this client. */
  get requestCount(): number {
    return this.made;
  }

  /** GET a path and return its decoded JSON, or `null` for an empty body. */
  get(path: string, query?: Query): Promise<unknown> {
    const run = this.queue.then(() => this.request(path, query));
    this.queue = run.catch(() => {});
    return run;
  }

  private async request(path: string, query: Query | undefined): Promise<unknown> {
    if (this.stopped) throw new GarminError(this.stopped.kind, path, this.stopped.status);
    try {
      return await this.attempt(path, query);
    } catch (error) {
      if (error instanceof GarminError && (error.kind === "rate_limited" || error.kind === "key_invalid")) {
        this.stopped = error;
      }
      throw error;
    }
  }

  private async attempt(path: string, query: Query | undefined): Promise<unknown> {
    const url = new URL(`${this.tokens.baseUrl}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));

    let refreshed = false;
    let forceRefresh = false;
    let retried = false;
    for (;;) {
      const token = await this.tokens.token({ forceRefresh });
      forceRefresh = false;
      if (this.made >= this.maxRequests) throw new GarminError("budget", path);
      if (this.made > 0) await this.sleep(this.spacingMs);
      this.made++;

      let response: Response;
      let text = "";
      try {
        response = await this.fetchImpl(url, {
          headers: { Accept: "application/json", Authorization: `Bearer ${token.accessToken}` },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        // Inside the try: the timeout can also fire while the body is still arriving.
        if (response.ok) text = await response.text();
      } catch {
        if (retried) throw new GarminError("network", path);
        retried = true;
        await this.sleep(RETRY_DELAY_MS);
        continue;
      }

      if (response.ok) {
        if (!text.trim()) return null;
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw new GarminError("unexpected", path, response.status);
        }
      }

      await response.body?.cancel().catch(() => {});
      if (response.status === 401 && !refreshed) {
        // The token was revoked or expired early: exchange the key once more.
        refreshed = true;
        forceRefresh = true;
        continue;
      }
      if (response.status >= 500 && !retried) {
        retried = true;
        await this.sleep(RETRY_DELAY_MS);
        continue;
      }
      throw new GarminError(kindForStatus(response.status), path, response.status);
    }
  }
}
