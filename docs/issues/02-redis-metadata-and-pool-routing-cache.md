## Summary

Even with Redis enabled, HookRelay still hits PostgreSQL on the hot ingestion/drain path for metadata that changes rarely:

- `resolveOrgWorkspaceWebhookTarget()` (`src/ingestion/resolve-target.ts`) queries `workspaces JOIN organizations` on every incoming HTTP webhook.
- `SegmentedWal` (`src/ingestion/wal.ts`) and `WebhookSpool` (`src/ingestion/spool.ts`) query `workspaces` and `sources` per event during drain.
- `routeCommonPoolEvent()` (`src/delivery/pool-routing.ts`) runs 3+ queries per common-pool event (`organizations`, `organization_pool_subscriptions`, `endpoints`).
- `loadSourceRoutes()` (`src/routing.ts`) hits Redis twice per event (`GET routever:<ws>` + `GET route:<ws>:<src>:<ver>`) with no short L1 in-memory cache.

Adding Redis caching with version-key invalidation—plus a tiny L1 TTL cache (2–5 seconds) in front of Redis—removes most repetitive read load from both PostgreSQL and Redis.

## Target Files

- `src/ingestion/resolve-target.ts`
- `src/ingestion/wal.ts` and `src/ingestion/spool.ts`
- `src/delivery/pool-routing.ts`
- `src/routing.ts`
- Invalidation hooks in:
  - `src/api/sources.ts` (create/update/delete/import source)
  - `src/api/workspaces.ts` (create/update/delete workspace)
  - `src/api/endpoints.ts` (create/update/delete endpoint, especially `event_type` / `active` changes)
  - `src/api/admin.ts` (organization `domain_id`, `slug`, `status` changes, pool subscription changes)
  - `src/api/routers.ts` (already calls `invalidateRouteCache`)

## Key Design (Matches Existing `routever:` Pattern)

HookRelay already uses version-key invalidation in `src/routing.ts`:

```ts
`${redisKeyPrefix()}:routever:${workspaceId}`
`${redisKeyPrefix()}:route:${workspaceId}:${sourceId}:${version}`
```

Extend that exact pattern to avoid `SCAN`/`DEL` storms across Redis clusters:

| Cache Target | Version Key | Entry Key | TTL |
|---|---|---|---|
| Webhook URL target `(orgOrDomain, workspaceSlug) -> workspace_id` | `wsver:global` | `wstarget:<orgOrDomain>:<workspaceSlug>:<ver>` | 300 s |
| Workspace row by ID/slug | `wsver:global` | `ws:<key>:<ver>` | 300 s |
| Source row `(workspace_id, source_name)` | `srcver:<workspaceId>` | `src:<workspaceId>:<sourceName>:<ver>` | 60 s |
| Organization lookup by `domain_id` | `orgver:global` | `orgdom:<domainId>:<ver>` | 120 s |
| Common-pool target endpoints `(poolSourceId, orgId, eventType)` | `poolver:<orgId>` | `poolmatch:<poolSourceId>:<orgId>:<eventType>:<ver>` | 60 s |

## Implementation Guide

### 1. Create a small shared cache helper (`src/cache.ts`)

Provide a reusable L1 + Redis helper with negative caching (short TTL for misses to blunt 404/invalid-URL floods):

```ts
export interface CachedFetchOptions<T> {
  l1Key: string;
  l1TtlMs?: number;      // e.g. 2_000–5_000 ms
  redisKey?: string;
  redisTtlSec?: number;  // e.g. 60–300 s
  negativeTtlSec?: number; // e.g. 5–10 s for null/not-found
  maxL1Entries?: number; // bounded LRU eviction (e.g. 2_000)
  loader: () => Promise<T>;
}
```

- On L1 hit (not expired): return immediately (zero network round trips).
- On Redis hit: populate L1, parse JSON, return.
- On miss: invoke `loader()`, store in Redis + L1, return.
- Always fail open to `loader()` if Redis throws.

### 2. Add L1 cache in front of Redis in `src/routing.ts`

In `loadSourceRoutes(db, workspaceId, sourceId)`:
- Cache the resolved `RouteMatch[]` in a bounded process-local `Map` with TTL `3_000 ms` (configurable via `ROUTE_L1_CACHE_MS`, `0` disables).
- Clear the local L1 entry immediately inside `invalidateRouteCache(workspaceId)` as well as calling `redis.incr(versionKey(workspaceId))`.
- Keep Redis `ROUTE_CACHE_TTL_SEC = 60` unchanged.

### 3. Cache `resolveOrgWorkspaceWebhookTarget()`

In `src/ingestion/resolve-target.ts`:
- Look up `${orgKey}:${wsKey}` via `wsver:global` + L1 cache (TTL `5 s` L1 / `300 s` Redis; negative cache `5 s` for unknown URLs).
- Invalidate `wsver:global` on workspace create/rename/delete and organization `domain_id` / `slug` changes.

### 4. Cache workspace & source metadata in `wal.ts` and `spool.ts`

- Cache workspace lookup (`id`, `slug`, `organization_id`) and active source record (`id`, `name`, `provider`, `visibility`, `allow_get`, `signing_secret`, `rate_limit_count`, `rate_limit_window_sec`) with `srcver:<workspaceId>`.
- Invalidate `srcver:<workspaceId>` on source create/update/toggle/delete/import (including `signing_secret` rotation!).
- **Security note:** Verify that rotating or clearing `signing_secret` or deactivating a source invalidates `srcver:<workspaceId>` immediately so the L1 cache TTL (`2–3 s` max) is the strict upper bound on stale secrets across sibling `ingest` processes.

### 5. Cache common-pool org & endpoint matching in `src/delivery/pool-routing.ts`

- Cache the `organizations` lookup by `LOWER(domain_id)` (`orgver:global`).
- Cache the merged `MatchedPoolEndpoint[]` result from `organization_pool_subscriptions` + `endpoints WHERE organization_id = $1 AND event_type = $2 AND active = 1` under `poolver:<orgId>`.
- Invalidate `poolver:<orgId>` whenever:
  - An organization pool subscription is created, updated, toggled, or deleted.
  - An endpoint in that organization is created, updated (`event_type`, `active`, `initial_delay_ms`, `workspace_id`), or deleted.

### 6. Optional Pub/Sub fast-clear for L1 caches

When an API pod calls `invalidate*Cache(...)`, publish a lightweight message on `hookrelay:cache:inv` so sibling API/ingest/worker pods drop their L1 entry immediately instead of waiting for the 2–5 s L1 TTL.

## Edge Cases & Safety

- **No stale-security surprises:** Keep L1 TTL short (`2–5 s`) and explicitly exclude deleted/deactivated sources from `active = 1` responses on every invalidation.
- **Negative caching:** Use a short TTL (`5 s`) and bounded L1 size (`maxL1Entries`) so random webhook URL scans cannot exhaust memory.
- **No Redis required:** Everything must continue working transparently when `tryGetRedis()` returns `null`.
- **Single-flight dedupe (optional):** Coalesce concurrent cache misses for the same key within a process to prevent thundering herds after invalidation.

## Verification

- Unit tests verifying:
  - Cache hit avoids DB query on second lookup.
  - Invalidation bumps Redis version key and clears L1 entry.
  - `signing_secret` rotation / source deactivation takes effect immediately on the mutating process and after L1 TTL on another instance.
  - Negative cache returns `null` for unknown org/workspace without repeated DB queries.
  - Common-pool subscription and endpoint `event_type` mutations invalidate `poolver:<orgId>`.
- Verify `HOOKRELAY_SEED_SAMPLE_ORGS` and multi-organization integration tests (`tests/multi-tenant.test.ts`) still pass.
