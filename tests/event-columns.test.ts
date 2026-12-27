import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import type { Pool } from 'pg';
import {
  columnMatchesEvent,
  columnSpecificity,
  extractCustomFieldsForEvents,
  formatCustomFieldValue,
  normalizeColumnKey,
} from '../src/event-columns.js';
import { eventColumnRoutes } from '../src/api/event-columns.js';

describe('Custom Events Table Columns', () => {
  it('applies wildcard matching when organization, source, or event_type is null', () => {
    const globalCol = { organization_id: null, source_name: null, event_type: null };
    const orgCol = { organization_id: 'org_acme', source_name: null, event_type: null };
    const srcCol = { organization_id: 'org_acme', source_name: 'stripe', event_type: null };
    const exactCol = { organization_id: 'org_acme', source_name: 'stripe', event_type: 'invoice.paid' };

    expect(columnMatchesEvent(globalCol, { organization_id: 'org_beta', source_name: 'github', event_type: 'push' })).toBe(true);
    expect(columnMatchesEvent(orgCol, { organization_id: 'org_acme', source_name: 'github', event_type: 'push' })).toBe(true);
    expect(columnMatchesEvent(orgCol, { organization_id: 'org_beta', source_name: 'stripe', event_type: 'invoice.paid' })).toBe(false);
    expect(columnMatchesEvent(srcCol, { organization_id: 'org_acme', source_name: 'STRIPE', event_type: 'charge.succeeded' })).toBe(true);
    expect(columnMatchesEvent(srcCol, { organization_id: 'org_acme', source_name: 'github', event_type: 'push' })).toBe(false);
    expect(columnMatchesEvent(exactCol, { organization_id: 'org_acme', source_name: 'stripe', event_type: 'invoice.paid' })).toBe(true);
    expect(columnMatchesEvent(exactCol, { organization_id: 'org_acme', source_name: 'stripe', event_type: 'charge.succeeded' })).toBe(false);

    expect(columnSpecificity(exactCol)).toBeGreaterThan(columnSpecificity(srcCol));
    expect(columnSpecificity(srcCol)).toBeGreaterThan(columnSpecificity(orgCol));
    expect(columnSpecificity(orgCol)).toBeGreaterThan(columnSpecificity(globalCol));
  });

  it('normalizes column keys and formats primitive/object payload values', () => {
    expect(normalizeColumnKey(undefined, 'Customer Email')).toBe('customer_email');
    expect(normalizeColumnKey('Order-ID', 'Order')).toBe('order-id');
    expect(formatCustomFieldValue('alice@example.com')).toBe('alice@example.com');
    expect(formatCustomFieldValue(42)).toBe('42');
    expect(formatCustomFieldValue(true)).toBe('true');
    expect(formatCustomFieldValue({ a: 1 })).toBe('{"a":1}');
    expect(formatCustomFieldValue(null)).toBeNull();
  });

  it('extracts only needed payload paths with specificity precedence', async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        { id: 'evt_1', f_0: 'specific@acme.com' },
      ],
      rowCount: 1,
    });
    const map = await extractCustomFieldsForEvents(
      { query } as unknown as Pool,
      [{ id: 'evt_1', organization_id: 'org_acme', source_name: 'stripe', event_type: 'invoice.paid' }],
      [
        {
          id: 'c1',
          organization_id: null,
          source_name: null,
          event_type: null,
          column_key: 'email',
          label: 'Email',
          payload_path: 'email',
          enabled: true,
          sort_order: 10,
          default_width: null,
          created_at: '',
          updated_at: '',
        },
        {
          id: 'c2',
          organization_id: 'org_acme',
          source_name: 'stripe',
          event_type: null,
          column_key: 'email',
          label: 'Stripe Email',
          payload_path: 'data.customer_email',
          enabled: true,
          sort_order: 20,
          default_width: null,
          created_at: '',
          updated_at: '',
        },
      ],
    );

    expect(map.get('evt_1')).toEqual({ email: 'specific@acme.com' });
    // Only the winning more-specific path should be queried!
    expect(query.mock.calls[0][0]).toContain("pg_input_is_valid(e.body, 'jsonb')");
    expect(query.mock.calls[0][1][1]).toEqual(['data', 'customer_email']);
  });

  it('blocks non-Site-Admin from creating global columns and supports export/import', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM event_table_columns')) {
        return {
          rows: [
            {
              id: 'ecol_1',
              organization_id: 'org_acme',
              organization_domain_id: 'acme',
              source_name: 'stripe',
              event_type: null,
              column_key: 'customer_email',
              label: 'Customer Email',
              payload_path: 'data.email',
              enabled: 1,
              sort_order: 100,
              default_width: 180,
              created_at: '2026-12-27T00:00:00.000Z',
              updated_at: '2026-12-27T00:00:00.000Z',
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    });

    const app = Fastify();
    app.decorate('db', { query } as unknown as Pool);
    app.addHook('onRequest', async (req) => {
      (req as any).authUser = {
        id: 'usr_acme',
        username: 'admin@acme.test',
        is_env_admin: false,
        is_site_admin_org: false,
        organization_id: 'org_acme',
        org_role: 'admin',
      };
    });
    await app.register(eventColumnRoutes, { prefix: '/api/event-columns' });

    const forbidden = await app.inject({
      method: 'POST',
      url: '/api/event-columns',
      payload: { label: 'Global', payload_path: 'id', organization_id: null },
    });
    expect(forbidden.statusCode).toBe(403);

    const exported = await app.inject({ method: 'GET', url: '/api/event-columns/export' });
    expect(exported.statusCode).toBe(200);
    const json = exported.json();
    expect(json.format).toBe('hookrelay-event-columns');
    expect(json.columns[0].column_key).toBe('customer_email');
    await app.close();
  });
});
