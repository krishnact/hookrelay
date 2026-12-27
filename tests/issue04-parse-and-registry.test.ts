import { describe, it, expect, vi, afterEach } from 'vitest';
import { extractPoolRoutingMetadata } from '../src/delivery/pool-routing.js';
import { dispatchEventDeliveries } from '../src/delivery/router-dispatch.js';
import * as routingHooks from '../src/delivery/routing-hooks.js';

describe('Single-pass JSON parsing and lazy event registry (Issue 04)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reuses parsedBody in extractPoolRoutingMetadata without calling JSON.parse', () => {
    const parseSpy = vi.spyOn(JSON, 'parse');
    const result = extractPoolRoutingMetadata(
      '',
      {},
      '{"domain_id":"Acme","event_type":"order.created"}',
      null,
      { parsed: { domain_id: 'Acme', event_type: 'order.created' }, valid: true },
    );
    expect(result).toEqual({ domainId: 'acme', eventType: 'order.created' });
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it('parses JSON at most once when parsedBody is omitted', () => {
    const parseSpy = vi.spyOn(JSON, 'parse');
    const result = extractPoolRoutingMetadata(
      '',
      {},
      '{"domain_id":"acme","eventType":"invoice.paid"}',
      null,
    );
    expect(result).toEqual({ domainId: 'acme', eventType: 'invoice.paid' });
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it('skips eventRegistry freezing and JSON.parse when no domain_id or routing hook exists', async () => {
    vi.spyOn(routingHooks, 'hasRoutingHook').mockResolvedValue(false);
    const freezeSpy = vi.spyOn(Object, 'freeze');
    const parseSpy = vi.spyOn(JSON, 'parse');
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });

    await dispatchEventDeliveries(
      { query } as any,
      {
        eventId: 'evt_lazy',
        routes: [
          {
            router_id: 'rtr_1',
            router_name: 'orders',
            router_event_filter: null,
            router_transform_script: null,
            endpoint_id: 'ep_1',
            endpoint_name: 'one',
            endpoint_url: 'https://example.test/one',
            endpoint_dynamic: 0,
            endpoint_domain_id: 'acme',
            endpoint_event_type: 'order.created',
            endpoint_event_filter: null,
            initial_delay_ms: 0,
          },
        ],
        workspace: { id: 'ws_acme', slug: 'default' },
        source: { id: 'src_1', name: 'orders', provider: 'generic' },
        eventType: 'order.created',
        headers: {},
        body: '{"order":1}',
        parsedBody: { parsed: { order: 1 }, valid: true },
      },
    );

    expect(freezeSpy).not.toHaveBeenCalled();
    expect(parseSpy).not.toHaveBeenCalled();
  });
});
