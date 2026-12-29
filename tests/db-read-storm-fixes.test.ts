import { describe, expect, it, vi, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { invalidateSingleFlightByPrefix, singleFlightTtl } from '../src/cache.js';
import { readQueryWithTimeout } from '../src/db/query-timeout.js';
import { statsRoutes } from '../src/api/stats.js';
import { systemRoutes } from '../src/api/system.js';
import { diagnosticsRoutes } from '../src/api/diagnostics.js';
import { SCHEMA_SQL } from '../src/db/schema.js';

describe('database read-storm mitigations', () => {
  let app: FastifyInstance | null = null;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
  });

  it('coalesces concurrent singleFlightTtl callers and caches within TTL', async () => {
    const scope = {};
    let calls = 0;
    const loader = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return { value: 42 };
    };

    const [a, b, c] = await Promise.all([
      singleFlightTtl(scope, 'k', 5_000, loader),
      singleFlightTtl(scope, 'k', 5_000, loader),
      singleFlightTtl(scope, 'k', 5_000, loader),
    ]);
    expect(a).toEqual({ value: 42 });
    expect(b).toEqual({ value: 42 });
    expect(c).toEqual({ value: 42 });
    expect(calls).toBe(1);

    const d = await singleFlightTtl(scope, 'k', 5_000, loader);
    expect(d).toEqual({ value: 42 });
    expect(calls).toBe(1);

    invalidateSingleFlightByPrefix(scope, 'k');
    await singleFlightTtl(scope, 'k', 5_000, loader);
    expect(calls).toBe(2);
  });

  it('sets READ ONLY + LOCAL statement_timeout when pool supports connect()', async () => {
    const executed: string[] = [];
    const release = vi.fn();
    const client = {
      query: vi.fn(async (sql: string) => {
        executed.push(sql);
        return { rows: [{ ok: 1 }] };
      }),
      release,
    };
    const pool = {
      connect: vi.fn(async () => client),
      query: vi.fn(),
    } as any;

    const res = await readQueryWithTimeout(pool, 'SELECT 1', undefined, 12_345);
    expect(res.rows).toEqual([{ ok: 1 }]);
    expect(executed).toEqual([
      'BEGIN READ ONLY',
      'SET LOCAL statement_timeout = 12345',
      'SELECT 1',
      'COMMIT',
    ]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('drops unused JOIN events from unscoped GET /api/stats and caches repeated polls', async () => {
    const dbQuery = vi.fn(async (sql: string) => {
      if (sql.includes('FROM deliveries d')) {
        return { rows: [{ status: 'success', count: '10' }] };
      }
      return { rows: [{ total: '10', today: '2' }] };
    });

    app = Fastify();
    app.decorate('db', { query: dbQuery } as any);
    app.addHook('preHandler', async (req) => {
      (req as any).authUser = { is_env_admin: true };
    });
    await app.register(statsRoutes, { prefix: '/api/stats' });
    await app.ready();

    const first = await app.inject({ method: 'GET', url: '/api/stats' });
    expect(first.statusCode).toBe(200);
    expect(first.json().successful_deliveries).toBe(10);

    const deliverySql = dbQuery.mock.calls.map((c) => String(c[0])).find((s) => s.includes('FROM deliveries d'));
    expect(deliverySql).toBeTruthy();
    expect(deliverySql).not.toContain('JOIN events');
    expect(deliverySql).toContain('COUNT(*)');

    const callCountAfterFirst = dbQuery.mock.calls.length;
    const second = await app.inject({ method: 'GET', url: '/api/stats' });
    expect(second.statusCode).toBe(200);
    expect(dbQuery.mock.calls.length).toBe(callCountAfterFirst);
  });

  it('caches /api/system/status queue counts across overlapping polls', async () => {
    let queueCalls = 0;
    const dbQuery = vi.fn(async (sql: string) => {
      if (sql.includes('FROM deliveries d')) {
        queueCalls++;
        return { rows: [{ total_queued: 4, due_now: 2 }] };
      }
      return { rows: [{ '?column?': 1 }] };
    });

    app = Fastify();
    app.decorate('db', { query: dbQuery } as any);
    app.decorate('rateLimiter', {
      getStatus: () => ({ backend: 'redis', redis_configured: true, redis_connected: true, key_prefix: 'hookrelay:rl' }),
    } as any);
    app.decorate('getInFlightCount', () => 0);
    await app.register(systemRoutes, { prefix: '/api/system' });
    await app.ready();

    const [r1, r2] = await Promise.all([
      app.inject({ method: 'GET', url: '/api/system/status' }),
      app.inject({ method: 'GET', url: '/api/system/status' }),
    ]);
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(r1.json().queue.total_queued).toBe(4);
    expect(queueCalls).toBe(1);
  });

  it('uses index-friendly single-pass endpoint aggregation and last_error ordering in diagnostics', async () => {
    const seenSql: string[] = [];
    const dbQuery = vi.fn(async (sql: string) => {
      seenSql.push(sql);
      if (sql.includes('FROM workspaces')) {
        return { rows: [{ id: 'ws_default', slug: 'default', organization_id: 'org_default' }] };
      }
      if (sql.includes('AS orphaned_endpoint')) {
        return { rows: [{ orphaned_endpoint: 2 }] };
      }
      if (sql.includes('FROM endpoints e')) {
        return {
          rows: [
            {
              id: 'ep_1',
              url: 'https://example.com/hook',
              name: 'Primary',
              notes: null,
              active: 1,
              circuit_state: 'closed',
              circuit_failure_count: 0,
              circuit_last_failure_at: null,
              rate_limit_count: null,
              rate_limit_window_sec: null,
              max_in_flight: null,
              initial_delay_ms: 0,
              drain_policy: 'fifo',
              batch_size: null,
              batch_window_ms: null,
              pending_count: 3,
              retrying_count: 1,
              dead_count: 4,
              due_now_count: 2,
              deferred_count: 2,
              next_eligible_at: '2026-12-29T18:40:00.000Z',
              last_error: 'HTTP 502',
            },
          ],
        };
      }
      return { rows: [] };
    });

    app = Fastify();
    app.decorate('db', { query: dbQuery } as any);
    app.decorate('getWorkerDiagnostics', () => ({ running: false, in_flight: [], waiting_batches: [] }));
    app.decorate('forceWakeWorker', async () => ({ dispatched: 0, in_flight_count: 0 }));
    await app.register(diagnosticsRoutes, { prefix: '/api/diagnostics' });
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/api/diagnostics' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.queue_summary).toMatchObject({
      total_queued: 6,
      dead: 4,
      orphaned_endpoint: 2,
      due_now: 2,
      deferred_future: 2,
    });
    expect(body.stale).toBe(false);

    const endpointSql = seenSql.find((s) => s.includes('LEFT JOIN deliveries d ON d.endpoint_id = e.id'));
    expect(endpointSql).toContain("d.status IN ('pending', 'retrying', 'dead')");
    expect(endpointSql).toContain('ORDER BY d2.completed_at DESC NULLS LAST, d2.created_at DESC');
    expect(endpointSql).not.toContain('COALESCE(d2.completed_at, d2.created_at)');
    expect(seenSql.some((s) => s.includes('LEFT JOIN events ev'))).toBe(false);
  });

  it('declares targeted partial and covering indexes in SCHEMA_SQL', () => {
    expect(SCHEMA_SQL).toContain('idx_deliveries_due_unlocked_effective');
    expect(SCHEMA_SQL).toContain('idx_deliveries_queued_status');
    expect(SCHEMA_SQL).toContain('idx_deliveries_active_status');
    expect(SCHEMA_SQL).toContain('idx_deliveries_created_status');
  });
});
