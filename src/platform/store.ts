/**
 * The only storage the server needs: a string key-value store with expiry.
 * Cloudflare KV in production, a Map in tests and on Node.
 */
export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, ttlSeconds: number): Promise<void>;
}

export interface CacheStats {
  hits: number;
  misses: number;
  writes: number;
  errors: number;
}

export interface Cache extends KeyValueStore {
  readonly stats: CacheStats;
}

/** Cloudflare KV rejects expirations under 60 seconds. */
const MIN_TTL_SECONDS = 60;

interface KvNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export function kvStore(kv: KvNamespaceLike): KeyValueStore {
  return {
    get: (key) => kv.get(key),
    put: (key, value, ttlSeconds) =>
      kv.put(key, value, { expirationTtl: Math.max(MIN_TTL_SECONDS, Math.floor(ttlSeconds)) }),
  };
}

export function memoryStore(now: () => number = Date.now): KeyValueStore {
  const map = new Map<string, { value: string; expiresAt: number }>();
  return {
    async get(key) {
      const hit = map.get(key);
      if (!hit) return null;
      if (hit.expiresAt <= now()) {
        map.delete(key);
        return null;
      }
      return hit.value;
    },
    async put(key, value, ttlSeconds) {
      map.set(key, { value, expiresAt: now() + ttlSeconds * 1000 });
    },
  };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const s = atob(text);
  const out = new Uint8Array(new ArrayBuffer(s.length));
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * A cache that is safe to lean on:
 *
 * - Values are encrypted with AES-GCM under a key derived (HKDF-SHA256) from `secret`. What sits
 *   in KV (a Garmin bearer token, health data) is unreadable without the Worker's own secret, and
 *   rotating the secret orphans every old entry instead of serving it.
 * - Keys are namespaced by a fingerprint of the secret, and the entry's key is bound as
 *   additional authenticated data, so a value cannot be replayed under another key.
 * - It never throws. A storage outage or an exhausted write quota degrades to "no cache".
 */
export function encryptedCache(store: KeyValueStore, secret: string): Cache {
  const stats: CacheStats = { hits: 0, misses: 0, writes: 0, errors: 0 };
  let material: Promise<{ key: CryptoKey; prefix: string }> | undefined;

  const derive = () =>
    (material ??= (async () => {
      const base = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
      const key = await crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: encoder.encode("garmin-mcp"), info: encoder.encode("cache-v1") },
        base,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
      const prefix = (await sha256Hex(`garmin-mcp cache namespace\0${secret}`)).slice(0, 12);
      return { key, prefix };
    })());

  return {
    stats,
    async get(logicalKey) {
      try {
        const { key, prefix } = await derive();
        const raw = await store.get(`${prefix}:${logicalKey}`);
        if (raw === null) {
          stats.misses++;
          return null;
        }
        const bytes = fromBase64(raw);
        const plain = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: encoder.encode(logicalKey) },
          key,
          bytes.subarray(12),
        );
        stats.hits++;
        return decoder.decode(plain);
      } catch {
        stats.errors++;
        return null;
      }
    },
    async put(logicalKey, value, ttlSeconds) {
      try {
        const { key, prefix } = await derive();
        const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
        const cipher = new Uint8Array(
          await crypto.subtle.encrypt(
            { name: "AES-GCM", iv, additionalData: encoder.encode(logicalKey) },
            key,
            encoder.encode(value),
          ),
        );
        const packed = new Uint8Array(iv.length + cipher.length);
        packed.set(iv);
        packed.set(cipher, iv.length);
        await store.put(`${prefix}:${logicalKey}`, toBase64(packed), ttlSeconds);
        stats.writes++;
      } catch {
        stats.errors++;
      }
    },
  };
}
