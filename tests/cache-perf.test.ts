import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Pool } from 'pg';
import {
  cachedFetch,
  clearAllL1Cache,
  invalidateOrgDomainCache,
  invalidatePoolMatchCache,
  invalidateWebhookTargetCache,
} from '../src/cache.js';
import { resolveOrgWorkspaceWebhookTarget } from '../src/ingestion/resolve-target.js';
import { invalidateRouteCache, loadSourceRoutes } from '../src/routing.js';
import { routeCommonPoolEvent } from '../src/delivery/pool-routing.js';

const mockRedis = {
  get: vi.fn(),
  set: vi.fn(),
  incr: vi.fn(),
};

vi.mock('../src/redis.js', () => ({
  redisKeyPrefix: () => 'hookrelay',
  tryGetRedis: () => mockRedis,
}));

vi.mock('../src/default-router.js', () => ({
  ensureDefaultRouter: vi.fn().mockResolvedValue('rtr_default'),
}));

describe('Redis + L1 metadata caching (Issue 02)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAllL1Cache();
    mockRedis.get.mockResolvedValue(null);
    mockRedis.set.mockResolvedValue('OK');
    mockRedis.incr.mockResolvedValue(1);
  });

  it('serves subsequent lookups from L1 without hitting Redis or DB', async () => {
    const loader = vi.fn().mockResolvedValue({ id: 'ws_1' });
    const first = await cachedFetch({
      l1Key: 'ws:acme',
      l1TtlMs: 5_000,
      redisVersionScope: 'wsver:global',
      redisKeyForVersion: (v) => `ws:acme:${v}`,
      redisTtlSec: 60,
      loader,
    });
    const second = await cachedFetch({
      l1Key: 'ws:acme',
      l1TtlMs: 5_000,
      redisVersionScope: 'wsver:global',
      redisKeyForVersion: (v) => `ws:acme:${v}`,
      redisTtlSec: 60,
      loader,
    });

    expect(first).toEqual({ id: 'ws_1' });
    expect(second).toEqual({ id: 'ws_1' });
    expect(loader).toHaveBeenCalledTimes(1);
    expect(mockRedis.get).toHaveBeenCalledTimes(2); // version + key on first miss only
    expect(mockRedis.set).toHaveBeenCalledTimes(1);
  });

  it('negative-caches null results for resolveOrgWorkspaceWebhookTarget and invalidates on bump', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
    const db = { query } as unknown as Pool;

    expect(await resolveOrgWorkspaceWebhookTarget(db, 'missing', 'default')).toBeNull();
    expect(await resolveOrgWorkspaceWebhookTarget(db, 'missing', 'default')).toBeNull();
    expect(query).toHaveBeenCalledTimes(1);

    await invalidateWebhookTargetCache();
    expect(mockRedis.incr).toHaveBeenCalledWith('hookrelay:wsver:global');

    query.mockResolvedValueOnce({ rows: [{ id: 'ws_new' }], rowCount: 1 });
    expect(await resolveOrgWorkspaceWebhookTarget(db, 'missing', 'default')).toBe('ws_new');
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('caches loadSourceRoutes in L1 and clears on invalidateRouteCache', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
    const db = { query } as unknown as Pool;

    await loadSourceRoutes(db, 'ws_1', 'src_1');
    await loadSourceRoutes(db, 'ws_1', 'src_1');
    expect(query).toHaveBeenCalledTimes(1);
    expect(mockRedis.get).toHaveBeenCalledTimes(2);

    await invalidateRouteCache('ws_1');
    expect(mockRedis.incr).toHaveBeenCalledWith('hookrelay:routever:ws_1');

    await loadSourceRoutes(db, 'ws_1', 'src_1');
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('caches common-pool org and endpoint matches and invalidates via orgver/poolver', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM organizations')) {
        return { rows: [{ id: 'org_acme', slug: 'acme', status: 'active', is_site_admin: 0 }], rowCount: 1 };
      }
      if (sql.includes('FROM organization_pool_subscriptions')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM endpoints')) {
        return {
          rows: [{ id: 'ep_1', workspace_id: 'ws_acme', initial_delay_ms: 0 }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    });
    const db = { query } as unknown as Pool;
    const baseInput = {
      poolEventId: 'evt_p1',
      poolSourceId: 'src_pool',
      eventType: 'order.created',
      headers: {},
      body: JSON.stringify({ domain_id: 'acme', event_type: 'order.created' }),
    };

    const r1 = await routeCommonPoolEvent(db, baseInput);
    expect(r1.status).toBe('routed');
    const orgReads1 = query.mock.calls.filter(([s]) => String(s).includes('FROM organizations')).length;
    const epReads1 = query.mock.calls.filter(([s]) => String(s).includes('FROM endpoints')).length;
    expect(orgReads1).toBe(1);
    expect(epReads1).toBe(1);

    await routeCommonPoolEvent(db, { ...baseInput, poolEventId: 'evt_p2' });
    const orgReads2 = query.mock.calls.filter(([s]) => String(s).includes('FROM organizations')).length;
    const epReads2 = query.mock.calls.filter(([s]) => String(s).includes('FROM endpoints')).length;
    expect(orgReads2).toBe(1);
    expect(epReads2).toBe(1);

    await invalidateOrgDomainCache();
    await invalidatePoolMatchCache('org_acme');
    expect(mockRedis.incr).toHaveBeenCalledWith('hookrelay:orgver:global');
    expect(mockRedis.incr).toHaveBeenCalledWith('hookrelay:poolver:org_acme');

    await routeCommonPoolEvent(db, { ...baseInput, poolEventId: 'evt_p3' });
    const orgReads3 = query.mock.calls.filter(([s]) => String(s).includes('FROM organizations')).length;
    const epReads3 = query.mock.calls.filter(([s]) => String(s).includes('FROM endpoints')).length;
    expect(orgReads3).toBe(2);
    expect(epReads3).toBe(2);
  });
});
