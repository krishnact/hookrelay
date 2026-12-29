import type { Pool, QueryResult, QueryResultRow } from 'pg';

const DEFAULT_DASHBOARD_TIMEOUT_MS = 15_000;

export function resolveDashboardQueryTimeoutMs(): number {
  const raw = process.env.DASHBOARD_QUERY_TIMEOUT_MS;
  if (!raw) return DEFAULT_DASHBOARD_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_DASHBOARD_TIMEOUT_MS;
  return Math.max(1_000, Math.min(120_000, parsed));
}

/**
 * Execute a read-only PostgreSQL query guarded by SET LOCAL statement_timeout
 * so a slow dashboard/status/metrics query is cancelled by PostgreSQL instead of
 * piling up for minutes. Falls back to db.query() for lightweight test mocks
 * that do not implement connect().
 */
export async function readQueryWithTimeout<T extends QueryResultRow = any>(
  db: Pool,
  text: string,
  params?: unknown[],
  timeoutMs: number = resolveDashboardQueryTimeoutMs(),
): Promise<QueryResult<T>> {
  const safeTimeoutMs = Math.max(1_000, Math.min(120_000, Math.floor(timeoutMs)));
  if (typeof db.connect !== 'function') {
    return db.query<T>(text, params);
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${safeTimeoutMs}`);
    const result = await client.query<T>(text, params);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
