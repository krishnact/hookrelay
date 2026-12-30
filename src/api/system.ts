import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { staleWhileRevalidateTtl } from '../cache.js';
import { readQueryWithTimeout } from '../db/query-timeout.js';
import { firstEligibleDueSql, retryBackoffDueSql } from '../delivery/delay.js';
import { isRedisConnected } from '../redis.js';
import { systemState, type SystemStateSnapshot } from '../system-state.js';
import { isRecoveryEnvForced, setGlobalRecoveryMode } from '../recovery-mode.js';
import { writeAuditLog } from '../audit.js';
import { getBuildInfo, type BuildInfo } from '../version.js';
import { inspectWalDirectory, type WalDiskSnapshot } from '../ingestion/wal.js';

export interface ReadinessCheckResult {
  httpStatus: 200 | 503;
  body: {
    status: 'ok' | 'draining' | 'recovery' | 'shutting_down' | 'unhealthy';
    ready: boolean;
    version: string;
    build: BuildInfo;
    uptime: number;
    timestamp: string;
    system: SystemStateSnapshot;
    checks: {
      postgres: {
        ok: boolean;
        latency_ms: number | null;
        error?: string;
      };
      redis: {
        backend: string;
        redis_configured: boolean;
        redis_connected: boolean;
        key_prefix: string;
      };
      spool: {
        ok: boolean;
        pending_files: number;
        rejected_files: number;
        recycle_bin_files: number;
        recycle_bin_non_empty: boolean;
        moved_to_recycle_bin_total: number;
        pending_warn_threshold: number;
        rejected_warn_threshold: number;
        rejected_max_files: number;
        counts_approximate: boolean;
        warning: boolean;
        warning_reasons: string[];
        draining: boolean;
      };
      wal: WalDiskSnapshot | null;
    };
    rate_limiter: {
      backend: string;
      redis_configured: boolean;
      redis_connected: boolean;
      key_prefix: string;
    };
  };
}

export async function evaluateReadiness(fastify: FastifyInstance): Promise<ReadinessCheckResult> {
  const sys = systemState.getState();
  const rl = fastify.rateLimiter?.getStatus() ?? {
    backend: 'redis' as const,
    redis_configured: true,
    redis_connected: isRedisConnected(),
    key_prefix: 'hookrelay:rl',
  };
  const spoolStatus = fastify.webhookSpool?.getStatus();
  let walSnapshot: WalDiskSnapshot | null = null;
  try {
    walSnapshot = inspectWalDirectory();
  } catch {
    walSnapshot = null;
  }

  let pgOk = false;
  let pgLatencyMs: number | null = null;
  let pgError: string | undefined;

  if (fastify.db) {
    const start = Date.now();
    try {
      if (systemState.isRecovery()) {
        await readQueryWithTimeout(fastify.db, 'SELECT 1', undefined, 2_000);
      } else {
        await fastify.db.query('SELECT 1');
      }
      pgOk = true;
      pgLatencyMs = Date.now() - start;
    } catch (err) {
      pgOk = false;
      pgLatencyMs = Date.now() - start;
      pgError = err instanceof Error ? err.message : String(err);
    }
  } else {
    pgError = 'Database not initialized';
  }

  const redisOk = Boolean(rl.redis_connected);
  const ready = sys.mode === 'up' && pgOk && redisOk;
  let status: 'ok' | 'draining' | 'recovery' | 'shutting_down' | 'unhealthy';
  if (sys.mode === 'shutting_down') {
    status = 'shutting_down';
  } else if (sys.mode === 'recovery') {
    status = 'recovery';
  } else if (sys.mode === 'draining') {
    status = 'draining';
  } else if (!pgOk || !redisOk) {
    status = 'unhealthy';
  } else {
    status = 'ok';
  }

  return {
    httpStatus: ready ? 200 : 503,
    body: {
      status,
      ready,
      version: '0.2.0',
      build: getBuildInfo(),
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      system: sys,
      checks: {
        postgres: {
          ok: pgOk,
          latency_ms: pgLatencyMs,
          ...(pgError ? { error: pgError } : {}),
        },
        redis: rl,
        spool: {
          ok: true,
          pending_files: spoolStatus?.pending_files ?? 0,
          rejected_files: spoolStatus?.rejected_files ?? 0,
          recycle_bin_files: spoolStatus?.recycle_bin_files ?? 0,
          recycle_bin_non_empty: spoolStatus?.recycle_bin_non_empty ?? false,
          moved_to_recycle_bin_total: spoolStatus?.moved_to_recycle_bin_total ?? 0,
          pending_warn_threshold: spoolStatus?.pending_warn_threshold ?? 1000,
          rejected_warn_threshold: spoolStatus?.rejected_warn_threshold ?? 1000,
          rejected_max_files: spoolStatus?.rejected_max_files ?? 10000,
          counts_approximate: spoolStatus?.counts_approximate ?? false,
          warning: spoolStatus?.warning ?? false,
          warning_reasons: spoolStatus?.warning_reasons ?? [],
          draining: spoolStatus?.draining ?? false,
        },
        wal: walSnapshot,
      },
      rate_limiter: rl,
    },
  };
}

const SYSTEM_QUEUE_FRESH_TTL_MS = 30_000;
const SYSTEM_QUEUE_STALE_TTL_MS = 5 * 60_000;

async function buildSystemStatus(fastify: FastifyInstance) {
  const readiness = await evaluateReadiness(fastify);
  let queuedDeliveries = 0;
  let dueDeliveries = 0;
  let oldestQueuedAt: string | null = null;
  let oldestQueuedAgeMs: number | null = null;
  let queueSnapshotAt: string | null = null;

  // Never scan deliveries while in recovery mode.
  if (readiness.body.checks.postgres.ok && fastify.db && !systemState.isRecovery()) {
    try {
      const cached = await staleWhileRevalidateTtl(
        fastify.db,
        'system:queue_counts',
        SYSTEM_QUEUE_FRESH_TTL_MS,
        SYSTEM_QUEUE_STALE_TTL_MS,
        async () => {
          const res = await readQueryWithTimeout<{
            total_queued: number;
            due_now: number;
            oldest_queued_at: Date | string | null;
          }>(
            fastify.db,
            `SELECT
               COUNT(*)::int AS total_queued,
               COUNT(CASE WHEN ${firstEligibleDueSql('d', 'NOW()')} AND ${retryBackoffDueSql('d', 'NOW()')} THEN 1 END)::int AS due_now,
               MIN(d.created_at) AS oldest_queued_at
             FROM deliveries d
             WHERE d.status IN ('pending', 'retrying')`,
          );
          const rawOldest = res.rows[0]?.oldest_queued_at;
          const oldestIso =
            rawOldest instanceof Date
              ? rawOldest.toISOString()
              : typeof rawOldest === 'string' && rawOldest
                ? rawOldest
                : null;
          return {
            total_queued: res.rows[0]?.total_queued ?? 0,
            due_now: res.rows[0]?.due_now ?? 0,
            oldest_queued_at: oldestIso,
          };
        },
      );
      queuedDeliveries = cached.value.total_queued;
      dueDeliveries = cached.value.due_now;
      oldestQueuedAt = cached.value.oldest_queued_at;
      if (oldestQueuedAt) {
        const parsedMs = Date.parse(oldestQueuedAt);
        if (Number.isFinite(parsedMs)) {
          oldestQueuedAgeMs = Math.max(0, Date.now() - parsedMs);
        }
      }
      queueSnapshotAt = new Date(cached.cachedAt).toISOString();
    } catch {
      // Non-fatal while DB is unhealthy or query timed out
    }
  }

  return {
    ...readiness.body,
    queue: {
      total_queued: queuedDeliveries,
      due_now: dueDeliveries,
      in_flight: fastify.getInFlightCount?.() ?? 0,
      oldest_queued_at: oldestQueuedAt,
      oldest_queued_age_ms: oldestQueuedAgeMs,
      snapshot_at: queueSnapshotAt,
    },
  };
}

export const systemRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/status', async () => {
    return buildSystemStatus(fastify);
  });

  fastify.post('/drain', async (request, reply) => {
    const body = (request.body ?? {}) as { reason?: string };
    const before = systemState.getState();
    if (before.mode === 'shutting_down') {
      return reply.status(409).send({
        error: 'Instance is already shutting down',
        ...(await buildSystemStatus(fastify)),
      });
    }
    systemState.markDraining(body.reason);
    fastify.log.warn(
      { reason: systemState.getState().reason },
      '[hookrelay] System entered draining mode (health checks now return 503)',
    );
    return buildSystemStatus(fastify);
  });

  fastify.post('/resume', async (_request, reply) => {
    const before = systemState.getState();
    if (before.mode === 'shutting_down') {
      return reply.status(409).send({
        error: 'Cannot resume while instance is shutting down',
        ...(await buildSystemStatus(fastify)),
      });
    }
    if (before.mode === 'recovery') {
      if (isRecoveryEnvForced()) {
        return reply.status(409).send({
          error: 'Recovery mode is forced by HOOKRELAY_RECOVERY_MODE environment variable.',
          ...(await buildSystemStatus(fastify)),
        });
      }
      await setGlobalRecoveryMode(false);
    } else {
      systemState.markUp();
    }
    fastify.log.info('[hookrelay] System resumed accepting traffic (health checks return 200 when healthy)');
    return buildSystemStatus(fastify);
  });

  fastify.post('/recovery', async (request, reply) => {
    const body = (request.body ?? {}) as { enabled?: boolean; reason?: string };
    if (typeof body.enabled !== 'boolean') {
      return reply.status(400).send({ error: 'Request body must include boolean "enabled".' });
    }

    const before = systemState.getState();
    if (before.mode === 'shutting_down') {
      return reply.status(409).send({
        error: 'Cannot toggle recovery mode while instance is shutting down.',
        ...(await buildSystemStatus(fastify)),
      });
    }

    if (!body.enabled && isRecoveryEnvForced()) {
      return reply.status(409).send({
        error: 'Recovery mode is forced by HOOKRELAY_RECOVERY_MODE environment variable.',
        ...(await buildSystemStatus(fastify)),
      });
    }

    const { propagated_via_redis } = await setGlobalRecoveryMode(body.enabled, body.reason);
    fastify.log.warn(
      { enabled: body.enabled, reason: systemState.getState().reason, propagated_via_redis },
      body.enabled
        ? '[hookrelay] Entered recovery mode (non-essential APIs paused, ingest WAL-only)'
        : '[hookrelay] Exited recovery mode (resuming normal operations)',
    );

    if (fastify.db && request.authUser) {
      void writeAuditLog(fastify.db, {
        actorUserId: request.authUser.id,
        action: body.enabled ? 'system.recovery.enable' : 'system.recovery.disable',
        resourceType: 'system',
        resourceId: 'global',
        metadata: { reason: body.reason ?? null, propagated_via_redis },
        ip: request.ip,
      }).catch(() => {});
    }

    return {
      ...(await buildSystemStatus(fastify)),
      propagated_via_redis,
      env_forced: isRecoveryEnvForced(),
    };
  });

  fastify.get('/recovery/pg-activity', async () => {
    const checkedAt = new Date().toISOString();
    try {
      const res = await readQueryWithTimeout<{
        pid: number;
        state: string | null;
        wait_event_type: string | null;
        wait_event: string | null;
        backend_type: string | null;
        duration_ms: number | null;
        query: string | null;
      }>(
        fastify.db,
        `SELECT
           pid,
           state,
           wait_event_type,
           wait_event,
           backend_type,
           CASE
             WHEN query_start IS NOT NULL
             THEN GREATEST(0, ROUND(EXTRACT(EPOCH FROM (now() - query_start)) * 1000))::double precision
             ELSE NULL
           END AS duration_ms,
           LEFT(regexp_replace(COALESCE(query, ''), '\\s+', ' ', 'g'), 240) AS query
         FROM pg_stat_activity
         WHERE pid <> pg_backend_pid()
           AND backend_type = 'client backend'
           AND state IN ('active', 'idle in transaction', 'idle in transaction (aborted)')
         ORDER BY query_start ASC NULLS LAST
         LIMIT 100`,
        undefined,
        4_000,
      );
      return {
        checked_at: checkedAt,
        postgres_reachable: true,
        error: null,
        queries: res.rows.map((r) => ({
          pid: Number(r.pid),
          state: r.state ?? 'unknown',
          wait_event_type: r.wait_event_type ?? null,
          wait_event: r.wait_event ?? null,
          duration_ms: r.duration_ms === null ? null : Math.round(Number(r.duration_ms)),
          query: r.query ?? '',
        })),
      };
    } catch (err) {
      return {
        checked_at: checkedAt,
        postgres_reachable: false,
        error: err instanceof Error ? err.message : 'Failed to inspect pg_stat_activity',
        queries: [],
      };
    }
  });

  fastify.post('/recovery/pg-cancel', async (request, reply) => {
    const body = (request.body ?? {}) as {
      pid?: number;
      cancel_all_reads?: boolean;
      force_terminate?: boolean;
    };

    const method = body.force_terminate === true ? 'terminate' : 'cancel';
    const pgFn = method === 'terminate' ? 'pg_terminate_backend' : 'pg_cancel_backend';

    if (!body.cancel_all_reads) {
      const pid = Number(body.pid);
      if (!Number.isInteger(pid) || pid <= 0) {
        return reply.status(400).send({ error: 'Provide a valid positive integer "pid" or set "cancel_all_reads": true.' });
      }
    }

    const sql = body.cancel_all_reads
      ? `SELECT pid, ${pgFn}(pid) AS signaled
         FROM pg_stat_activity
         WHERE pid <> pg_backend_pid()
           AND backend_type = 'client backend'
           AND state = 'active'
           AND query ~* '^\\s*(SELECT|WITH)\\b'
           AND query !~* '\\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE)\\b'`
      : `SELECT pid, ${pgFn}(pid) AS signaled
         FROM pg_stat_activity
         WHERE pid = $1
           AND pid <> pg_backend_pid()
           AND backend_type = 'client backend'
           AND state = 'active'`;

    const params = body.cancel_all_reads ? [] : [Number(body.pid)];

    let signaledRows: Array<{ pid: number; signaled: boolean }> = [];
    try {
      if (typeof fastify.db.connect === 'function') {
        const client = await fastify.db.connect();
        try {
          await client.query('BEGIN');
          await client.query('SET LOCAL statement_timeout = 4000');
          const res = await client.query<{ pid: number; signaled: boolean }>(sql, params);
          await client.query('COMMIT');
          signaledRows = res.rows;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      } else {
        const res = await fastify.db.query<{ pid: number; signaled: boolean }>(sql, params);
        signaledRows = res.rows;
      }
    } catch (err) {
      return reply.status(503).send({
        error: err instanceof Error ? err.message : 'Failed to signal PostgreSQL backend.',
      });
    }

    const cancelledPids = signaledRows.filter((r) => r.signaled).map((r) => Number(r.pid));

    if (fastify.db && request.authUser) {
      void writeAuditLog(fastify.db, {
        actorUserId: request.authUser.id,
        action: method === 'terminate' ? 'system.recovery.pg_terminate' : 'system.recovery.pg_cancel',
        resourceType: 'postgres',
        resourceId: body.cancel_all_reads ? 'all_reads' : String(body.pid),
        metadata: { cancelled_pids: cancelledPids },
        ip: request.ip,
      }).catch(() => {});
    }

    return {
      ok: true,
      method,
      count: cancelledPids.length,
      cancelled_pids: cancelledPids,
    };
  });

  fastify.post('/spool/clear-rejected', async () => {
    const res = await fastify.webhookSpool.clearRejected(5000);
    return {
      success: true,
      ...res,
    };
  });

  fastify.post('/spool/empty-recycle-bin', async (request, reply) => {
    const body = (request.body ?? {}) as { confirm?: boolean };
    if (body.confirm !== true) {
      return reply.status(400).send({
        error: 'Permanent deletion requires { "confirm": true } in the request body.',
      });
    }
    const res = await fastify.webhookSpool.emptyRecycleBin(5000);
    return {
      success: true,
      ...res,
    };
  });
};
