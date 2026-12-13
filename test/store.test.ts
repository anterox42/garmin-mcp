import { describe, expect, it } from "vitest";
import { encryptedCache, memoryStore, type KeyValueStore } from "../src/platform/store.js";

function spyStore() {
  const raw = new Map<string, string>();
  const store: KeyValueStore = {
    get: async (k) => raw.get(k) ?? null,
    put: async (k, v) => void raw.set(k, v),
  };
  return { raw, store };
}

describe("encryptedCache", () => {
  it("round-trips values and counts hits and misses", async () => {
    const cache = encryptedCache(memoryStore(), "secret-a");
    expect(await cache.get("k")).toBeNull();
    await cache.put("k", JSON.stringify({ hrv_ms: 71, text: "сон" }), 60);
    expect(JSON.parse((await cache.get("k"))!)).toEqual({ hrv_ms: 71, text: "сон" });
    expect(cache.stats).toEqual({ hits: 1, misses: 1, writes: 1, errors: 0 });
  });

  it("stores neither the value nor the logical key in the clear", async () => {
    const { raw, store } = spyStore();
    await encryptedCache(store, "secret-a").put("garmin-token:abc", "eyJ.super-secret-token.sig", 60);
    const [[key, value]] = [...raw.entries()] as [[string, string]];
    expect(value).not.toContain("super-secret-token");
    expect(atob(value)).not.toContain("super-secret-token");
    expect(key.endsWith(":garmin-token:abc")).toBe(true);
  });

  it("encrypts the same value differently each time", async () => {
    const { raw, store } = spyStore();
    const cache = encryptedCache(store, "secret-a");
    await cache.put("k", "same", 60);
    const first = [...raw.values()][0];
    await cache.put("k", "same", 60);
    expect([...raw.values()][0]).not.toBe(first);
  });

  it("cannot read entries written under another secret", async () => {
    const { store } = spyStore();
    await encryptedCache(store, "old-key").put("k", "v", 60);
    expect(await encryptedCache(store, "new-key").get("k")).toBeNull();
  });

  it("rejects a value moved to another key, or tampered with", async () => {
    const { raw, store } = spyStore();
    const cache = encryptedCache(store, "secret-a");
    await cache.put("a", "value-a", 60);
    const [[keyA, valueA]] = [...raw.entries()] as [[string, string]];
    raw.set(keyA.replace(/:a$/, ":b"), valueA);
    expect(await cache.get("b")).toBeNull();
    raw.set(keyA, `${valueA.slice(0, -4)}AAAA`);
    expect(await cache.get("a")).toBeNull();
    raw.set(keyA, "not base64 at all !!!");
    expect(await cache.get("a")).toBeNull();
    expect(cache.stats.errors).toBe(3);
  });

  it("never throws when storage fails", async () => {
    const broken: KeyValueStore = {
      get: async () => {
        throw new Error("KV unavailable");
      },
      put: async () => {
        throw new Error("KV write quota exceeded");
      },
    };
    const cache = encryptedCache(broken, "secret-a");
    await expect(cache.put("k", "v", 60)).resolves.toBeUndefined();
    await expect(cache.get("k")).resolves.toBeNull();
    expect(cache.stats.errors).toBe(2);
  });
});

describe("memoryStore", () => {
  it("expires entries", async () => {
    let now = 0;
    const store = memoryStore(() => now);
    await store.put("k", "v", 10);
    now = 9_999;
    expect(await store.get("k")).toBe("v");
    now = 10_000;
    expect(await store.get("k")).toBeNull();
  });
});
