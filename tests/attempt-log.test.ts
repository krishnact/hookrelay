import { describe, it, expect, vi } from 'vitest';
import type { Pool } from 'pg';
import {
  capBodyForAttempt,
  recordDeliveryAttempt,
  recordDeliveryAttemptsBatch,
  type DeliveryAttemptRecord,
} from '../src/delivery/attempt-log.js';

function makeRecord(overrides: Partial<DeliveryAttemptRecord> = {}): DeliveryAttemptRecord {
  return {
    deliveryId: 'del_1',
    attempt: 1,
    status: 'success',
    requestMethod: 'POST',
    requestUrl: 'https://example.test/webhook',
    requestHeaders: { 'content-type': 'application/json' },
    requestBody: '{"req":"' + 'a'.repeat(500) + '"}',
    responseStatus: 200,
    responseHeaders: { 'content-type': 'application/json' },
    responseBody: '{"res":"' + 'b'.repeat(500) + '"}',
    error: null,
    durationMs: 42,
    attemptedAt: '2026-12-26T12:00:00.000Z',
    ...overrides,
  };
}

describe('Configurable delivery attempt body storage (Issue 06)', () => {
  it('supports full, failed_only, truncated, and none storage modes', () => {
    const big = 'x'.repeat(200);

    expect(
      capBodyForAttempt(big, 'success', false, {
        mode: 'full',
        successBodyLimit: 10,
        failureBodyLimit: 50,
        storeRequestBodyOnSuccess: true,
      }),
    ).toHaveLength(200);

    expect(
      capBodyForAttempt(big, 'success', false, {
        mode: 'failed_only',
        successBodyLimit: 0,
        failureBodyLimit: 50,
        storeRequestBodyOnSuccess: true,
      }),
    ).toBeNull();

    expect(
      capBodyForAttempt(big, 'failed', false, {
        mode: 'failed_only',
        successBodyLimit: 0,
        failureBodyLimit: 50,
        storeRequestBodyOnSuccess: true,
      }),
    ).toHaveLength(50);

    expect(
      capBodyForAttempt(big, 'success', false, {
        mode: 'truncated',
        successBodyLimit: 12,
        failureBodyLimit: 50,
        storeRequestBodyOnSuccess: true,
      }),
    ).toHaveLength(12);

    expect(
      capBodyForAttempt(big, 'failed', true, {
        mode: 'none',
        successBodyLimit: 12,
        failureBodyLimit: 50,
        storeRequestBodyOnSuccess: true,
      }),
    ).toBeNull();

    expect(
      capBodyForAttempt(big, 'success', true, {
        mode: 'full',
        successBodyLimit: 12,
        failureBodyLimit: 50,
        storeRequestBodyOnSuccess: false,
      }),
    ).toBeNull();
  });

  it('applies policy in single and batch attempt inserts', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    const db = { query } as unknown as Pool;
    const policy = {
      mode: 'failed_only' as const,
      successBodyLimit: 8,
      failureBodyLimit: 100,
      storeRequestBodyOnSuccess: false,
    };

    await recordDeliveryAttempt(db, makeRecord({ status: 'success' }), policy);
    expect(query.mock.calls[0][1][7]).toBeNull(); // request_body omitted
    expect(query.mock.calls[0][1][10]).toHaveLength(8); // response_body capped

    query.mockClear();
    const sharedReq = 'R'.repeat(200);
    const sharedRes = 'S'.repeat(200);
    await recordDeliveryAttemptsBatch(
      db,
      [
        makeRecord({ deliveryId: 'del_ok', status: 'success', requestBody: sharedReq, responseBody: sharedRes }),
        makeRecord({ deliveryId: 'del_err', status: 'failed', requestBody: sharedReq, responseBody: sharedRes }),
      ],
      policy,
    );
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1][7]).toEqual([null, 'R'.repeat(100)]);
    expect(query.mock.calls[0][1][10]).toEqual(['S'.repeat(8), 'S'.repeat(100)]);
  });
});
