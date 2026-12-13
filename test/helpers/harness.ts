import { GarminClient } from "../../src/garmin/client.js";
import { TokenProvider } from "../../src/garmin/token.js";
import { encryptedCache, memoryStore, type KeyValueStore } from "../../src/platform/store.js";
import { HealthService } from "../../src/service.js";
import { createGarminMock, MOCK_API_KEY, type GarminMockOptions } from "./garmin-mock.js";

export const TODAY = "2026-12-13";

export interface HarnessOptions extends Partial<GarminMockOptions> {
  keyExpires?: string;
  maxRequests?: number;
}

/** A Garmin mock plus a way to start fresh "requests" (new client and service) over one shared store. */
export function harness(options: HarnessOptions = {}) {
  const today = options.today ?? TODAY;
  let nowMs = Date.parse(`${today}T07:41:00Z`);
  const now = () => nowMs;
  const mock = createGarminMock({ ...options, today, now });
  const store: KeyValueStore = memoryStore(now);

  const request = () => {
    const cache = encryptedCache(store, MOCK_API_KEY);
    const tokens = new TokenProvider({ apiKey: MOCK_API_KEY, store: cache, fetch: mock.fetch, now, sleep: async () => {} });
    const client = new GarminClient({ tokens, fetch: mock.fetch, sleep: async () => {}, maxRequests: options.maxRequests });
    const service = new HealthService({
      client,
      tokens,
      cache,
      timeZone: "Europe/Madrid",
      keyExpires: options.keyExpires,
      now: () => new Date(nowMs),
    });
    return { service, client, tokens, cache };
  };

  const advance = (ms: number) => {
    nowMs += ms;
  };
  return { mock, store, today, request, advance, ...request() };
}
