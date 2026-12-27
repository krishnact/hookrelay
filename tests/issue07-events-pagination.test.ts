import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import type { Pool } from 'pg';
import { eventRoutes } from '../src/api/events.js';

describe('GET /api/events pagination & LATERAL optimization (Issue 07)', () => {
  it('uses COUNT(*), paginate-first CTE, and LEFT JOIN LATERAL for offset pagination', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('COUNT(*)::text AS count')) {
        return { rows: [{ count: '2' }], rowCount: 1 };
      }
      return {
        rows: [
          {
            id: 'evt_2',
            event_type: 'order.created',
            received_at: '2026-12-26T12:00:02.000Z',
            signature_valid: 1,
            organization_id: 'org_default',
            workspace_id: 'ws_default',
            workspace_slug: 'default',
            organization_slug: 'default',
            organization_name: 'Default Organization',
            organization_domain_id: 'default',
            source_name: 'orders',
            source_provider: 'generic',
            delivery_count: 1,
            success_count: 1,
            failed_count: 0,
            pending_count: 0,
            retrying_count: 0,
            dead_count: 0,
            transform_failed_count: 0,
            endpoints: [],
            last_completed_at: '2026-12-26T12:00:03.000Z',
            next_attempt_at: null,
            last_attempt_at: '2026-12-26T12:00:03.000Z',
          },
        ],
        rowCount: 1,
      };
    });

    const app = Fastify();
    app.decorate('db', { query } as unknown as Pool);
    app.addHook('onRequest', async (req) => {
      (req as any).authUser = {
        id: 'usr_admin',
        username: 'admin',
        is_env_admin: true,
        is_site_admin_org: true,
        organization_id: 'org_site_admin',
        org_role: 'super_admin',
      };
    });
    await app.register(eventRoutes, { prefix: '/api/events' });

    const res = await app.inject({ method: 'GET', url: '/api/events?page=1&per_page=1' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.total).toBe(2);
    expect(body.next_cursor).toBe('2026-12-26T12:00:02.000Z|evt_2');

    const countSql = String(query.mock.calls[0][0]);
    expect(countSql).toContain('COUNT(*)::text AS count');
    expect(countSql).not.toContain('COUNT(DISTINCT');

    const listSql = String(query.mock.calls[1][0]);
    expect(listSql).toContain('WITH page_events AS');
    expect(listSql).toContain('LEFT JOIN LATERAL');
    expect(listSql).toContain('ORDER BY e.received_at DESC, e.id DESC');
    await app.close();
  });

  it('applies keyset cursor predicate when ?cursor=<ts>|<id> is supplied', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('COUNT(*)')) return { rows: [{ count: '50' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });

    const app = Fastify();
    app.decorate('db', { query } as unknown as Pool);
    app.addHook('onRequest', async (req) => {
      (req as any).authUser = {
        id: 'usr_admin',
        username: 'admin',
        is_env_admin: true,
        is_site_admin_org: true,
        organization_id: 'org_site_admin',
        org_role: 'super_admin',
      };
    });
    await app.register(eventRoutes, { prefix: '/api/events' });

    const cursor = encodeURIComponent('2026-12-26T12:00:02.000Z|evt_2');
    const res = await app.inject({ method: 'GET', url: `/api/events?per_page=20&cursor=${cursor}` });
    expect(res.statusCode).toBe(200);

    const [listSql, listParams] = query.mock.calls[1];
    expect(String(listSql)).toContain('(e.received_at, e.id) < ($1::timestamptz, $2)');
    expect(String(listSql)).not.toContain('OFFSET');
    expect(listParams).toEqual(['2026-12-26T12:00:02.000Z', 'evt_2', 20]);
    await app.close();
  });
});
