import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import type { SpoolEnvelope } from '../src/ingestion/spool.js';
import { WebhookSpool } from '../src/ingestion/spool.js';
import { SegmentedWal } from '../src/ingestion/wal.js';
import { drainEnvelopeBatchToPostgres } from '../src/ingestion/batch-drain.js';
import { clearAllL1Cache } from '../src/cache.js';

const mockClientQuery = vi.fn();
const mockWithTransaction = vi.fn(async (fn: (client: PoolClient) => Promise<unknown>) =>
  fn({ query: mockClientQuery } as unknown as PoolClient),
);

vi.mock('../src/db/connection.js', () => ({
  getPool: () => ({ query: mockClientQuery } as unknown as Pool),
  withTransaction: (fn: (client: PoolClient) => Promise<unknown>) => mockWithTransaction(fn),
}));

vi.mock('../src/api/sse.js', () => ({
  broadcastSSE: vi.fn(),
  notifyDashboardEventNew: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/delivery/worker.js', () => ({
  deliveryEvents: { emit: vi.fn() },
}));

vi.mock('../src/routing.js', () => ({
  loadSourceRoutes: vi.fn().mockResolvedValue([
    {
      router_id: 'rtr_1',
      router_name: 'default',
      router_event_filter: null,
      router_transform_script: null,
      endpoint_id: 'ep_1',
      endpoint_name: 'ep-1',
      endpoint_url: 'https://example.test/hook',
      endpoint_dynamic: 0,
      endpoint_event_filter: null,
      initial_delay_ms: 0,
    },
  ]),
}));

vi.mock('../src/delivery/router-dispatch.js', () => ({
  dispatchEventDeliveries: vi.fn().mockResolvedValue(['del_1']),
}));

function makeEnvelope(id: string, overrides: Partial<SpoolEnvelope> = {}): SpoolEnvelope {
  return {
    version: 1,
    event_id: id,
    workspace_slug: 'ws_acme',
    source_name: 'orders',
    headers: { 'content-type': 'application/json' },
    body_base64: Buffer.from(JSON.stringify({ id }), 'utf8').toString('base64'),
    query: '',
    auth_token_valid: false,
    sha256: 'unused',
    received_at: '2026-12-26T12:00:00.000Z',
    ...overrides,
  };
}

describe('Micro-batched WAL and spool drain (Issue 01)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAllL1Cache();
  });

  it('batches workspace/source lookup, inserts accepted events via unnest(), and emits one pg_notify', async () => {
    const mockPoolQuery = vi.fn(async (sql: string) => {
      if (sql.includes('FROM workspaces')) {
        return { rows: [{ id: 'ws_acme', slug: 'default', organization_id: 'org_acme' }], rowCount: 1 };
      }
      if (sql.includes('FROM sources s')) {
        return {
          rows: [
            {
              id: 'src_orders',
              workspace_id: 'ws_acme',
              name: 'orders',
              provider: 'generic',
              signing_secret: null,
              allow_get: 0,
              active: 1,
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    });

    mockClientQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO events')) {
        // Simulate evt_dup already existing (omitted from RETURNING id)
        return { rows: [{ id: 'evt_1' }, { id: 'evt_2' }], rowCount: 2 };
      }
      if (sql.includes('pg_notify')) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0, params };
    });

    const outcomes = await drainEnvelopeBatchToPostgres(
      [
        makeEnvelope('evt_1'),
        makeEnvelope('evt_bad_ws', { workspace_slug: 'ws_missing' }),
        makeEnvelope('evt_dup'),
        makeEnvelope('evt_2'),
      ],
      { logPrefix: 'test-batch', db: { query: mockPoolQuery } as unknown as Pool },
    );

    expect(outcomes).toEqual(['accepted', 'rejected', 'accepted', 'accepted']);
    expect(mockPoolQuery).toHaveBeenCalledTimes(2);
    expect(mockWithTransaction).toHaveBeenCalledTimes(1);

    const eventInserts = mockClientQuery.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO events'));
    expect(eventInserts).toHaveLength(1);
    expect(eventInserts[0][0]).toContain('unnest(');
    expect(eventInserts[0][1][0]).toEqual(['evt_1', 'evt_dup', 'evt_2']);

    const notifies = mockClientQuery.mock.calls.filter(([sql]) => String(sql).includes('pg_notify'));
    expect(notifies).toHaveLength(1);
  });

  it('falls back to single-row commits on non-transient DB errors without poisoning valid siblings', async () => {
    const mockPoolQuery = vi.fn(async (sql: string) => {
      if (sql.includes('FROM workspaces')) {
        return { rows: [{ id: 'ws_acme', slug: 'default', organization_id: 'org_acme' }], rowCount: 1 };
      }
      if (sql.includes('FROM sources s')) {
        return {
          rows: [
            {
              id: 'src_orders',
              workspace_id: 'ws_acme',
              name: 'orders',
              provider: 'generic',
              signing_secret: null,
              allow_get: 0,
              active: 1,
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    });

    mockClientQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO events')) {
        const ids = (params?.[0] as string[]) ?? [];
        if (ids.includes('evt_bad_data')) {
          const err = new Error('invalid byte sequence for encoding "UTF8"') as Error & { code: string };
          err.code = '22021';
          throw err;
        }
        return { rows: ids.map((id) => ({ id })), rowCount: ids.length };
      }
      return { rows: [], rowCount: 0 };
    });

    const outcomes = await drainEnvelopeBatchToPostgres(
      [makeEnvelope('evt_ok_1'), makeEnvelope('evt_bad_data'), makeEnvelope('evt_ok_2')],
      { logPrefix: 'test-fallback', db: { query: mockPoolQuery } as unknown as Pool },
    );

    expect(outcomes).toEqual(['accepted', 'rejected', 'accepted']);
    // 1 batch attempt + 3 single-row fallback attempts
    expect(mockWithTransaction).toHaveBeenCalledTimes(4);
  });

  describe('SegmentedWal and WebhookSpool batchHandler integration', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), 'hookrelay-batch-drain-'));
    });

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
    });

    it('SegmentedWal passes multiple frames to batchHandler in one call and advances checkpoint once', async () => {
      const batches: string[][] = [];
      const wal = new SegmentedWal(tmpDir, undefined, {
        groupCommitMs: 0,
        drainBatchSize: 10,
        batchHandler: async (envelopes) => {
          batches.push(envelopes.map((e) => e.event_id));
          return envelopes.map((e) => (e.event_id === 'evt_b' ? 'rejected' : 'accepted'));
        },
      });
      try {
        await wal.appendAndVerify({ eventId: 'evt_a', sourceName: 's', headers: {}, rawBody: Buffer.from('{}') });
        await wal.appendAndVerify({ eventId: 'evt_b', sourceName: 's', headers: {}, rawBody: Buffer.from('{}') });
        await wal.appendAndVerify({ eventId: 'evt_c', sourceName: 's', headers: {}, rawBody: Buffer.from('{}') });

        const res = await wal.drainOnce();
        expect(batches).toEqual([['evt_a', 'evt_b', 'evt_c']]);
        expect(res.drained).toBe(2);
        expect(res.rejected).toBe(1);
        expect(res.pending_bytes).toBe(0);
      } finally {
        wal.close();
      }
    });

    it('WebhookSpool passes multiple files to batchHandler in one call', async () => {
      const batches: string[][] = [];
      const spool = new WebhookSpool(tmpDir, undefined, {
        drainCommitBatchSize: 10,
        batchHandler: async (envelopes) => {
          batches.push(envelopes.map((e) => e.event_id));
          return envelopes.map((e) => (e.event_id === 'evt_2' ? 'rejected' : 'accepted'));
        },
      });
      spool.writeAndVerify({ eventId: 'evt_1', sourceName: 's', headers: {}, rawBody: Buffer.from('{}') });
      spool.writeAndVerify({ eventId: 'evt_2', sourceName: 's', headers: {}, rawBody: Buffer.from('{}') });
      spool.writeAndVerify({ eventId: 'evt_3', sourceName: 's', headers: {}, rawBody: Buffer.from('{}') });

      const res = await spool.drainOnce();
      expect(batches).toEqual([['evt_1', 'evt_2', 'evt_3']]);
      expect(res.drained).toBe(2);
      expect(res.rejected).toBe(1);
      expect(res.remaining).toBe(0);
      expect(spool.getStatus().rejected_files).toBe(1);
    });
  });
});
