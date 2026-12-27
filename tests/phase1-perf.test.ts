import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertRouteDeliveries, type RouteMatch } from '../src/routing.js';
import { recordDeliveryAttemptsBatch } from '../src/delivery/attempt-log.js';
import { applyTransform, checkoutBatchTransformContext } from '../src/delivery/transform.js';
import { clearTransformVmPools, getTransformPoolStats } from '../src/delivery/transform-runner.js';

describe('Phase 1 performance optimizations', () => {
  beforeEach(() => {
    clearTransformVmPools();
  });

  afterEach(() => {
    clearTransformVmPools();
  });

  it('inserts multiple route deliveries in a single unnest() round-trip', async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 3 }));
    const routes: RouteMatch[] = [
      {
        router_id: 'r1',
        router_name: 'default',
        router_event_filter: null,
        router_transform_script: null,
        endpoint_id: 'ep_1',
        endpoint_name: 'one',
        endpoint_url: 'https://example.test/1',
        endpoint_dynamic: 0,
        endpoint_event_filter: null,
        initial_delay_ms: 0,
      },
      {
        router_id: 'r1',
        router_name: 'default',
        router_event_filter: null,
        router_transform_script: null,
        endpoint_id: 'ep_2',
        endpoint_name: 'two',
        endpoint_url: 'https://example.test/2',
        endpoint_dynamic: 0,
        endpoint_event_filter: null,
        initial_delay_ms: 500,
      },
      {
        router_id: 'r1',
        router_name: 'default',
        router_event_filter: null,
        router_transform_script: null,
        endpoint_id: 'ep_3',
        endpoint_name: 'three',
        endpoint_url: 'https://example.test/3',
        endpoint_dynamic: 0,
        endpoint_event_filter: null,
        initial_delay_ms: 0,
      },
    ];

    const ids = await insertRouteDeliveries({ query } as any, {
      eventId: 'evt_1',
      routes,
      idPrefix: 'del_',
    });

    expect(ids).toHaveLength(3);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(String(sql)).toContain('unnest(');
    expect((params as unknown[][])[0]).toEqual(ids);
    expect((params as unknown[][])[3]).toEqual(['ep_1', 'ep_2', 'ep_3']);
  });

  it('inserts multiple delivery_attempts in a single unnest() round-trip', async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 2 }));
    const sharedHeaders = { 'content-type': 'application/json', authorization: 'Bearer secret' };
    const sharedRespHeaders = { 'x-ok': '1' };

    await recordDeliveryAttemptsBatch({ query } as any, [
      {
        deliveryId: 'del_1',
        attempt: 1,
        status: 'success',
        requestMethod: 'POST',
        requestUrl: 'https://example.test/batch',
        requestHeaders: sharedHeaders,
        requestBody: '{"batch":true}',
        responseStatus: 200,
        responseHeaders: sharedRespHeaders,
        responseBody: 'ok',
        error: null,
        durationMs: 42,
        attemptedAt: new Date().toISOString(),
      },
      {
        deliveryId: 'del_2',
        attempt: 2,
        status: 'success',
        requestMethod: 'POST',
        requestUrl: 'https://example.test/batch',
        requestHeaders: sharedHeaders,
        requestBody: '{"batch":true}',
        responseStatus: 200,
        responseHeaders: sharedRespHeaders,
        responseBody: 'ok',
        error: null,
        durationMs: 42,
        attemptedAt: new Date().toISOString(),
      },
    ]);

    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(String(sql)).toContain('unnest(');
    expect((params as unknown[][])[1]).toEqual(['del_1', 'del_2']);
    expect((params as unknown[][])[2]).toEqual([1, 2]);
  });

  it('reuses a single VM context checkout across batch transforms without leaking payloads', () => {
    const script = `return { payload: { key: _.snakeCase(payload.name), secretPresent: Boolean(payload.secret) } };`;
    const checkout = checkoutBatchTransformContext('org_batch', 'vm-pool', [script]);
    expect(checkout).not.toBeNull();

    try {
      const r1 = applyTransform(script, {
        body: JSON.stringify({ name: 'First Item', secret: 'top-secret' }),
        headers: { 'content-type': 'application/json' },
        eventType: null,
        sourceName: 'src',
        organizationId: 'org_batch',
        transformMode: 'vm-pool',
        vmCheckout: checkout,
      });
      const r2 = applyTransform(script, {
        body: JSON.stringify({ name: 'Second Item' }),
        headers: { 'content-type': 'application/json' },
        eventType: null,
        sourceName: 'src',
        organizationId: 'org_batch',
        transformMode: 'vm-pool',
        vmCheckout: checkout,
      });
      expect(JSON.parse(r1.body)).toEqual({ key: 'first_item', secretPresent: true });
      expect(JSON.parse(r2.body)).toEqual({ key: 'second_item', secretPresent: false });
    } finally {
      checkout?.release(true);
    }

    const stats = getTransformPoolStats();
    expect(stats.active_orgs).toBe(1);
    expect(stats.misses).toBe(1);
    expect(stats.total_contexts).toBe(1);
  });
});
