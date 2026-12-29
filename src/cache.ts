import { redisKeyPrefix, tryGetRedis } from './redis.js';

interface L1Entry {
  value: unknown;
  expiresAt: number;
}

const DEFAULT_MAX_L1_ENTRIES = 2_000;
const l1Store = new Map<string, L1Entry>();

const CACHE_MISS_SENTINEL = '__hookrelay_cache_miss__';

function getL1<T>(key: string): { hit: true; value: T } | { hit: false } {
  const entry = l1Store.get(key);
  if (!entry) return { hit: false };
  if (Date.now() > entry.expiresAt) {
    l1Store.delete(key);
    return { hit: false };
  }
  // Refresh insertion order for simple LRU eviction
  l1Store.delete(key);
  l1Store.set(key, entry);
  return { hit: true, value: entry.value as T };
}

function setL1(key: string, value: unknown, ttlMs: number, maxEntries = DEFAULT_MAX_L1_ENTRIES): void {
  if (ttlMs <= 0) return;
  if (l1Store.has(key)) l1Store.delete(key);
  while (l1Store.size >= maxEntries) {
    const oldest = l1Store.keys().next().value;
    if (oldest === undefined) break;
    l1Store.delete(oldest);
  }
  l1Store.set(key, { value, expiresAt: Date.now() + ttlMs });
}

export function clearL1ByPrefix(prefix: string): void {
  for (const key of l1Store.keys()) {
    if (key.startsWith(prefix)) {
      l1Store.delete(key);
    }
  }
}

export function clearAllL1Cache(): void {
  l1Store.clear();
}

export async function getRedisCacheVersion(scope: string): Promise<string> {
  const redis = tryGetRedis();
  if (!redis) return '0';
  try {
    return (await redis.get(`${redisKeyPrefix()}:${scope}`)) ?? '0';
  } catch {
    return '0';
  }
}

async function bumpRedisCacheVersion(scope: string): Promise<void> {
  const redis = tryGetRedis();
  if (!redis) return;
  try {
    await redis.incr(`${redisKeyPrefix()}:${scope}`);
  } catch (err) {
    console.warn(`[hookrelay-cache] Failed to bump version ${scope}: ${(err as Error).message}`);
  }
}

export interface CachedFetchOptions<T> {
  l1Key: string;
  l1TtlMs?: number;
  redisVersionScope?: string;
  redisKeyForVersion?: (version: string) => string;
  redisTtlSec?: number;
  negativeTtlSec?: number;
  maxL1Entries?: number;
  loader: () => Promise<T>;
}

/**
 * Two-tier L1 (bounded in-memory TTL) + Redis version-keyed cache helper.
 * Caches null/missing values for a shorter negative TTL to blunt 404 floods,
 * and always falls back cleanly to loader() when Redis is unavailable.
 */
export async function cachedFetch<T>(opts: CachedFetchOptions<T>): Promise<T> {
  const l1TtlMs = opts.l1TtlMs ?? 3_000;
  const maxEntries = opts.maxL1Entries ?? DEFAULT_MAX_L1_ENTRIES;

  if (l1TtlMs > 0) {
    const l1 = getL1<T>(opts.l1Key);
    if (l1.hit) return l1.value;
  }

  const redis = tryGetRedis();
  let versionedKey: string | null = null;
  if (redis && opts.redisVersionScope && opts.redisKeyForVersion) {
    try {
      const version = (await redis.get(`${redisKeyPrefix()}:${opts.redisVersionScope}`)) ?? '0';
      versionedKey = `${redisKeyPrefix()}:${opts.redisKeyForVersion(version)}`;
      const raw = await redis.get(versionedKey);
      if (raw !== null) {
        const value = (raw === CACHE_MISS_SENTINEL ? null : (JSON.parse(raw) as T)) as T;
        const negMs = Math.min(l1TtlMs, (opts.negativeTtlSec ?? 5) * 1000);
        setL1(opts.l1Key, value, value === null ? negMs : l1TtlMs, maxEntries);
        return value;
      }
    } catch {
      versionedKey = null;
    }
  }

  const loaded = await opts.loader();
  const isMiss = loaded === null || loaded === undefined;
  const ttlSec = isMiss ? (opts.negativeTtlSec ?? 5) : (opts.redisTtlSec ?? 60);
  const localTtlMs = isMiss ? Math.min(l1TtlMs, ttlSec * 1000) : l1TtlMs;

  if (redis && versionedKey && ttlSec > 0) {
    try {
      await redis.set(
        versionedKey,
        isMiss ? CACHE_MISS_SENTINEL : JSON.stringify(loaded),
        'EX',
        ttlSec,
      );
    } catch {
      // Fail open
    }
  }

  setL1(opts.l1Key, loaded, localTtlMs, maxEntries);
  return loaded;
}

// ─── Domain-specific invalidation helpers ─────────────────────────────────────

export async function invalidateWebhookTargetCache(): Promise<void> {
  clearL1ByPrefix('wstarget:');
  clearL1ByPrefix('ws:');
  await bumpRedisCacheVersion('wsver:global');
}

export async function invalidateSourceMetadataCache(workspaceId: string): Promise<void> {
  clearL1ByPrefix(`src:${workspaceId}:`);
  await bumpRedisCacheVersion(`srcver:${workspaceId}`);
}

export async function invalidateOrgDomainCache(): Promise<void> {
  clearL1ByPrefix('orgdom:');
  await bumpRedisCacheVersion('orgver:global');
}

export async function invalidatePoolMatchCache(organizationId: string): Promise<void> {
  clearL1ByPrefix(`poolmatch:${organizationId}:`);
  await bumpRedisCacheVersion(`poolver:${organizationId}`);
}

export function getL1CacheEntry<T>(key: string): { hit: true; value: T } | { hit: false } {
  return getL1<T>(key);
}

export function setL1CacheEntry(key: string, value: unknown, ttlMs: number, maxEntries = DEFAULT_MAX_L1_ENTRIES): void {
  setL1(key, value, ttlMs, maxEntries);
}

interface SingleFlightEntry<T> {
  hasValue: boolean;
  value?: T;
  expiresAt: number;
  pending?: Promise<T>;
}

const singleFlightStores = new WeakMap<object, Map<string, SingleFlightEntry<unknown>>>();

function getSingleFlightStore(scope: object): Map<string, SingleFlightEntry<unknown>> {
  let store = singleFlightStores.get(scope);
  if (!store) {
    store = new Map();
    singleFlightStores.set(scope, store);
  }
  return store;
}

/**
 * Per-scope (e.g. per db pool) single-flight + short TTL cache.
 * Coalesces concurrent callers onto one in-flight query and caches successes briefly
 * so overlapping dashboard/status polls never stack against PostgreSQL.
 */
export async function singleFlightTtl<T>(
  scope: object,
  key: string,
  ttlMs: number,
  loader: () => Promise<T>,
  maxEntries = 500,
): Promise<T> {
  const store = getSingleFlightStore(scope);
  const now = Date.now();
  const existing = store.get(key) as SingleFlightEntry<T> | undefined;

  if (existing?.hasValue && existing.expiresAt > now) {
    store.delete(key);
    store.set(key, existing as SingleFlightEntry<unknown>);
    return existing.value as T;
  }

  if (existing?.pending) {
    return existing.pending;
  }

  const pending = loader().then(
    (value) => {
      if (ttlMs > 0) {
        if (store.has(key)) store.delete(key);
        while (store.size >= maxEntries) {
          const oldest = store.keys().next().value;
          if (oldest === undefined) break;
          store.delete(oldest);
        }
        store.set(key, { hasValue: true, value, expiresAt: Date.now() + ttlMs });
      } else {
        store.delete(key);
      }
      return value;
    },
    (err) => {
      const current = store.get(key);
      if (current?.pending === pending) {
        store.delete(key);
      }
      throw err;
    },
  );

  store.set(key, {
    hasValue: false,
    expiresAt: 0,
    pending: pending as Promise<unknown>,
  });
  return pending;
}

export function invalidateSingleFlightByPrefix(scope: object, prefix: string): void {
  const store = singleFlightStores.get(scope);
  if (!store) return;
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) {
      store.delete(key);
    }
  }
}

interface SwrEntry<T> {
  hasValue: boolean;
  value?: T;
  freshUntil: number;
  staleUntil: number;
  pending?: Promise<T>;
}

const swrStores = new WeakMap<object, Map<string, SwrEntry<unknown>>>();

function getSwrStore(scope: object): Map<string, SwrEntry<unknown>> {
  let store = swrStores.get(scope);
  if (!store) {
    store = new Map();
    swrStores.set(scope, store);
  }
  return store;
}

/**
 * Stale-while-revalidate in-memory cache scoped per object (e.g. per db pool).
 * - Fresh hit: returns cached value immediately with zero DB work.
 * - Stale hit: returns last good value immediately and triggers one background refresh.
 * - Cold miss: coalesces concurrent callers onto one in-flight loader().
 */
export async function staleWhileRevalidateTtl<T>(
  scope: object,
  key: string,
  freshTtlMs: number,
  staleTtlMs: number,
  loader: () => Promise<T>,
  maxEntries = 500,
): Promise<{ value: T; stale: boolean; cachedAt: number }> {
  const store = getSwrStore(scope);
  const now = Date.now();
  const existing = store.get(key) as SwrEntry<T> | undefined;

  const startRefresh = (): Promise<T> => {
    const entry = (store.get(key) as SwrEntry<T> | undefined) ?? {
      hasValue: false,
      freshUntil: 0,
      staleUntil: 0,
    };
    if (entry.pending) return entry.pending;

    const pending = loader().then(
      (value) => {
        const ts = Date.now();
        if (store.has(key)) store.delete(key);
        while (store.size >= maxEntries) {
          const oldest = store.keys().next().value;
          if (oldest === undefined) break;
          store.delete(oldest);
        }
        store.set(key, {
          hasValue: true,
          value,
          freshUntil: ts + Math.max(0, freshTtlMs),
          staleUntil: ts + Math.max(freshTtlMs, staleTtlMs),
        });
        return value;
      },
      (err) => {
        const current = store.get(key) as SwrEntry<T> | undefined;
        if (current?.pending === pending) {
          if (current.hasValue) {
            store.set(key, { ...current, pending: undefined });
          } else {
            store.delete(key);
          }
        }
        throw err;
      },
    );

    store.set(key, { ...entry, pending });
    return pending;
  };

  if (existing?.hasValue && now < existing.freshUntil) {
    return {
      value: existing.value as T,
      stale: false,
      cachedAt: existing.freshUntil - Math.max(0, freshTtlMs),
    };
  }

  if (existing?.hasValue && now < existing.staleUntil) {
    if (!existing.pending) {
      void startRefresh().catch(() => {});
    }
    return {
      value: existing.value as T,
      stale: true,
      cachedAt: existing.freshUntil - Math.max(0, freshTtlMs),
    };
  }

  const value = await startRefresh();
  return { value, stale: false, cachedAt: Date.now() };
}

export function invalidateSwrByPrefix(scope: object, prefix: string): void {
  const store = swrStores.get(scope);
  if (!store) return;
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) {
      store.delete(key);
    }
  }
}
