import { nanoid } from 'nanoid';
import type { Pool, PoolClient } from 'pg';
import { computeFirstEligibleAt } from './delivery/delay.js';
import { matchesEventFilter } from './ingestion/parser.js';
import { redisKeyPrefix, tryGetRedis } from './redis.js';
import { clearL1ByPrefix, getL1CacheEntry, setL1CacheEntry } from './cache.js';

const ROUTE_CACHE_TTL_SEC = 60;
const ROUTE_L1_MAX_ENTRIES = 2_000;

function getRouteL1TtlMs(): number {
  const raw = process.env.ROUTE_L1_CACHE_MS;
  if (raw === undefined || raw === '') return 3_000;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 3_000;
}

export interface RouteMatch {
  router_id: string;
  router_name: string;
  router_event_filter: string | null;
  router_transform_script: string | null;
  router_transform_failure_policy?: string | null;
  endpoint_id: string;
  endpoint_name: string | null;
  endpoint_url: string;
  endpoint_dynamic: number;
  endpoint_event_filter: string | null;
  endpoint_event_type?: string | null;
  endpoint_domain_id?: string | null;
  initial_delay_ms: number;
}

type Queryable = Pool | PoolClient;

function parseFilter(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : null;
  } catch {
    return null;
  }
}

function versionKey(workspaceId: string): string {
  return `${redisKeyPrefix()}:routever:${workspaceId}`;
}

function cacheKey(workspaceId: string, sourceId: string, version: string): string {
  return `${redisKeyPrefix()}:route:${workspaceId}:${sourceId}:${version}`;
}

export async function invalidateRouteCache(workspaceId: string): Promise<void> {
  clearL1ByPrefix(`route:${workspaceId}:`);
  const redis = tryGetRedis();
  if (!redis) return;
  try {
    await redis.incr(versionKey(workspaceId));
  } catch (err) {
    console.warn(`[hookrelay-route] Failed to invalidate route cache: ${(err as Error).message}`);
  }
}

async function loadRoutesFromDb(
  db: Queryable,
  workspaceId: string,
  sourceId: string,
): Promise<RouteMatch[]> {
  const res = await db.query<RouteMatch>(
    `SELECT r.id AS router_id,
            r.name AS router_name,
            r.event_filter AS router_event_filter,
            r.transform_script AS router_transform_script,
            r.transform_failure_policy AS router_transform_failure_policy,
            e.id AS endpoint_id,
            e.name AS endpoint_name,
            e.url AS endpoint_url,
            e.dynamic AS endpoint_dynamic,
            e.event_filter AS endpoint_event_filter,
            e.event_type AS endpoint_event_type,
            o.domain_id AS endpoint_domain_id,
            e.initial_delay_ms
     FROM routers r
     JOIN router_sources rs ON rs.router_id = r.id
     JOIN router_endpoints re ON re.router_id = r.id
     JOIN endpoints e ON e.id = re.endpoint_id
     LEFT JOIN organizations o ON o.id = e.organization_id
     WHERE r.workspace_id = $1
       AND rs.source_id = $2
       AND r.active = 1
       AND e.active = 1
     ORDER BY r.is_default ASC, r.created_at ASC, e.created_at ASC`,
    [workspaceId, sourceId],
  );
  return res.rows;
}

export async function loadSourceRoutes(
  db: Queryable,
  workspaceId: string,
  sourceId: string,
): Promise<RouteMatch[]> {
  const l1TtlMs = getRouteL1TtlMs();
  const l1Key = `route:${workspaceId}:${sourceId}`;
  if (l1TtlMs > 0) {
    const l1 = getL1CacheEntry<RouteMatch[]>(l1Key);
    if (l1.hit) return l1.value;
  }

  const redis = tryGetRedis();
  if (redis) {
    try {
      const version = (await redis.get(versionKey(workspaceId))) ?? '0';
      const cached = await redis.get(cacheKey(workspaceId, sourceId, version));
      if (cached) {
        const parsed = JSON.parse(cached) as RouteMatch[];
        if (l1TtlMs > 0) setL1CacheEntry(l1Key, parsed, l1TtlMs, ROUTE_L1_MAX_ENTRIES);
        return parsed;
      }
      const routes = await loadRoutesFromDb(db, workspaceId, sourceId);
      await redis.set(cacheKey(workspaceId, sourceId, version), JSON.stringify(routes), 'EX', ROUTE_CACHE_TTL_SEC);
      if (l1TtlMs > 0) setL1CacheEntry(l1Key, routes, l1TtlMs, ROUTE_L1_MAX_ENTRIES);
      return routes;
    } catch (err) {
      console.warn(`[hookrelay-route] Redis route cache miss/fallback: ${(err as Error).message}`);
    }
  }
  const routes = await loadRoutesFromDb(db, workspaceId, sourceId);
  if (l1TtlMs > 0) setL1CacheEntry(l1Key, routes, l1TtlMs, ROUTE_L1_MAX_ENTRIES);
  return routes;
}

export function filterRoutesForEvent(routes: RouteMatch[], eventType: string | null): RouteMatch[] {
  return routes.filter((route) => {
    if (!matchesEventFilter(eventType, parseFilter(route.router_event_filter))) return false;
    if (!matchesEventFilter(eventType, parseFilter(route.endpoint_event_filter))) return false;
    return true;
  });
}

export async function resolveEventRoutes(
  db: Queryable,
  workspaceId: string,
  sourceId: string,
  eventType: string | null,
): Promise<RouteMatch[]> {
  const routes = await loadSourceRoutes(db, workspaceId, sourceId);
  return filterRoutesForEvent(routes, eventType);
}

export function computeDecisionEligibleAt(
  receivedAt: string | Date | null | undefined,
  initialDelayMs: number,
  delayMs?: number,
  deferUntil?: string | null,
): string | null {
  const extraDelay = typeof delayMs === 'number' && Number.isFinite(delayMs) ? Math.max(0, Math.floor(delayMs)) : 0;
  const delayed = computeFirstEligibleAt(receivedAt ?? new Date(), (initialDelayMs || 0) + extraDelay);
  if (!deferUntil) return delayed;
  const deferMs = Date.parse(deferUntil);
  if (!Number.isFinite(deferMs)) return delayed;
  const delayedMs = delayed ? Date.parse(delayed) : 0;
  const chosen = Math.max(delayedMs, deferMs);
  return chosen > Date.now() ? new Date(chosen).toISOString() : delayed;
}

export async function insertRouteDeliveries(
  db: Queryable,
  opts: {
    eventId: string;
    routes: RouteMatch[];
    receivedAt?: string | Date | null;
    immediate?: boolean;
    idPrefix?: string;
    status?: 'pending' | 'dead' | 'transform_failed';
    lastError?: string | null;
    maxRetries?: number | null;
    delayMs?: number;
    deferUntil?: string | null;
    transformedBody?: string | null;
    transformedHeaders?: Record<string, string> | null;
    transformedQuery?: string | null;
    endpointUrlOverrides?: Record<string, string>;
    transformFailedStage?: 'router' | 'endpoint' | null;
  },
): Promise<string[]> {
  if (opts.routes.length === 0) return [];
  const status = opts.status ?? 'pending';
  const completedAt = status === 'dead' ? new Date().toISOString() : null;
  const serializedHeaders = opts.transformedHeaders ? JSON.stringify(opts.transformedHeaders) : null;
  const failedStage = status === 'transform_failed' ? (opts.transformFailedStage ?? 'router') : null;
  const baseReceivedAt = opts.receivedAt ?? new Date();

  const ids: string[] = [];
  const eventIds: string[] = [];
  const routerIds: string[] = [];
  const endpointIds: string[] = [];
  const statuses: string[] = [];
  const firstEligibleAts: Array<string | null> = [];
  const lastErrors: Array<string | null> = [];
  const completedAts: Array<string | null> = [];
  const maxRetriesList: Array<number | null> = [];
  const transformedBodies: Array<string | null> = [];
  const transformedHeadersList: Array<string | null> = [];
  const transformedQueries: Array<string | null> = [];
  const urlOverrides: Array<string | null> = [];
  const failedStages: Array<string | null> = [];

  for (const route of opts.routes) {
    const deliveryId = opts.idPrefix ? `${opts.idPrefix}${nanoid(12)}` : nanoid();
    const firstEligibleAt =
      opts.immediate || status === 'dead'
        ? null
        : computeDecisionEligibleAt(
            baseReceivedAt,
            route.initial_delay_ms,
            opts.delayMs,
            opts.deferUntil,
          );
    ids.push(deliveryId);
    eventIds.push(opts.eventId);
    routerIds.push(route.router_id);
    endpointIds.push(route.endpoint_id);
    statuses.push(status);
    firstEligibleAts.push(firstEligibleAt);
    lastErrors.push(opts.lastError ?? null);
    completedAts.push(completedAt);
    maxRetriesList.push(opts.maxRetries ?? null);
    transformedBodies.push(opts.transformedBody ?? null);
    transformedHeadersList.push(serializedHeaders);
    transformedQueries.push(opts.transformedQuery ?? null);
    urlOverrides.push(opts.endpointUrlOverrides?.[route.endpoint_id] ?? null);
    failedStages.push(failedStage);
  }

  // Single round-trip batched insert via unnest()
  await db.query(
    `INSERT INTO deliveries (
       id, event_id, router_id, endpoint_id, status, first_eligible_at, last_error,
       completed_at, max_retries, router_transformed_body, router_transformed_headers,
       router_transformed_query, endpoint_url_override, transform_failed_stage
     )
     SELECT * FROM unnest(
       $1::text[],
       $2::text[],
       $3::text[],
       $4::text[],
       $5::text[],
       $6::timestamptz[],
       $7::text[],
       $8::timestamptz[],
       $9::int[],
       $10::text[],
       $11::text[],
       $12::text[],
       $13::text[],
       $14::text[]
     )`,
    [
      ids,
      eventIds,
      routerIds,
      endpointIds,
      statuses,
      firstEligibleAts,
      lastErrors,
      completedAts,
      maxRetriesList,
      transformedBodies,
      transformedHeadersList,
      transformedQueries,
      urlOverrides,
      failedStages,
    ],
  );
  return ids;
}
