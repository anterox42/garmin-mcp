import type { KeyValueStore } from "../platform/store.js";
import { sha256Hex } from "../platform/store.js";
import { GarminError, kindForStatus } from "./errors.js";

export const GARMIN_BASE_URL = "https://personal.connectapi.garmin.com";
export const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";

/** Garmin's own client replaces a token once less than an hour of it remains; so do we. */
const REFRESH_WINDOW_SECONDS = 60 * 60;
/** A token this close to expiry is not used at all. */
const MIN_USABLE_SECONDS = 60;
const TOKEN_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 400;

export interface BearerToken {
  accessToken: string;
  /** Seconds since the epoch, from the JWT `exp` claim. */
  expiresAt: number;
  /** Seconds since the epoch, when we received it. */
  issuedAt?: number;
}

export interface TokenProviderOptions {
  apiKey: string;
  /** Where the bearer token is kept between requests. Must be private: use `encryptedCache`. */
  store: KeyValueStore;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Milliseconds since the epoch. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Reads `exp` from a JWT without verifying it: the token is opaque to us, we only need its lifetime. */
export function jwtExpiration(token: string): number {
  const payload = token.split(".")[1];
  if (!payload) throw new Error("not a JWT");
  const b64 = payload.replace(/-/g, "+").replace(/_/g, "/");
  const json = JSON.parse(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "="))) as { exp?: unknown };
  if (typeof json.exp !== "number" || !Number.isFinite(json.exp)) throw new Error("JWT has no exp claim");
  return json.exp;
}

/**
 * Exchanges the Personal API key for a 24-hour bearer token and keeps it.
 *
 * There is no refresh token: when the bearer token nears expiry the key is exchanged again.
 * Concurrent callers share one exchange.
 */
export class TokenProvider {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly store: KeyValueStore;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private exchanges = 0;
  private memory: BearerToken | null = null;
  private pending: Promise<BearerToken> | null = null;
  private storeKey: Promise<string> | null = null;

  constructor(options: TokenProviderOptions) {
    const apiKey = options.apiKey?.trim();
    if (!apiKey) throw new GarminError("key_invalid", TOKEN_PATH);
    this.apiKey = apiKey;
    this.store = options.store;
    this.baseUrl = (options.baseUrl ?? GARMIN_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** Key exchanges attempted so far by this provider (each is a call to Garmin). */
  get exchangeCount(): number {
    return this.exchanges;
  }

  async token(options: { forceRefresh?: boolean } = {}): Promise<BearerToken> {
    if (!options.forceRefresh) {
      const cached = this.memory ?? (await this.readStored());
      if (cached && this.isFresh(cached)) {
        this.memory = cached;
        return cached;
      }
    }
    this.pending ??= this.exchange().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  /**
   * Replace a token in its last hour, as Garmin's client does. But a token that was already
   * short-lived when issued (the key's own last day) is kept for half its life instead, or every
   * call would exchange the key again.
   */
  private isFresh(token: BearerToken): boolean {
    const left = token.expiresAt - this.now() / 1000;
    const lifetime = token.expiresAt - (token.issuedAt ?? token.expiresAt - 24 * 60 * 60);
    return left > MIN_USABLE_SECONDS && left > Math.min(REFRESH_WINDOW_SECONDS, lifetime / 2);
  }

  /** A cached token is only reused for the same key and host. */
  private key(): Promise<string> {
    return (this.storeKey ??= sha256Hex(`${this.baseUrl}\0${this.apiKey}`).then((h) => `garmin-token:${h.slice(0, 32)}`));
  }

  private async readStored(): Promise<BearerToken | null> {
    try {
      const raw = await this.store.get(await this.key());
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<BearerToken>;
      if (typeof parsed.accessToken !== "string" || typeof parsed.expiresAt !== "number") return null;
      return {
        accessToken: parsed.accessToken,
        expiresAt: parsed.expiresAt,
        issuedAt: typeof parsed.issuedAt === "number" ? parsed.issuedAt : undefined,
      };
    } catch {
      return null;
    }
  }

  /** One exchange, retried once after a network failure or a 5xx. */
  private async exchange(): Promise<BearerToken> {
    try {
      return await this.exchangeOnce();
    } catch (error) {
      if (!(error instanceof GarminError) || (error.kind !== "network" && error.kind !== "upstream")) throw error;
      await this.sleep(RETRY_DELAY_MS);
      return this.exchangeOnce();
    }
  }

  private async exchangeOnce(): Promise<BearerToken> {
    this.exchanges++;
    let response: Response;
    let body = "";
    try {
      response = await this.fetchImpl(`${this.baseUrl}${TOKEN_PATH}`, {
        method: "POST",
        headers: { Accept: "*/*", Authorization: `ApiKey ${this.apiKey}` },
        signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      });
      // The body is the bare JWT, not JSON.
      if (response.ok) body = await response.text();
    } catch {
      throw new GarminError("network", TOKEN_PATH);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new GarminError(kindForStatus(response.status), TOKEN_PATH, response.status);
    }
    const accessToken = body.trim();
    let expiresAt: number;
    try {
      expiresAt = jwtExpiration(accessToken);
    } catch {
      throw new GarminError("unexpected", TOKEN_PATH, response.status);
    }
    const nowSeconds = this.now() / 1000;
    const token: BearerToken = { accessToken, expiresAt, issuedAt: Math.floor(nowSeconds) };
    this.memory = token;
    const ttl = Math.floor(expiresAt - nowSeconds - MIN_USABLE_SECONDS);
    if (ttl > 60) {
      await this.store.put(await this.key(), JSON.stringify(token), ttl).catch(() => {});
    }
    return token;
  }
}
