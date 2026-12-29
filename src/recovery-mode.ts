import type { Redis } from 'ioredis';
import { redisKeyPrefix, tryGetRedis } from './redis.js';
import { systemState, type SystemStateSnapshot } from './system-state.js';

export interface RecoveryControlPayload {
  mode: 'up' | 'recovery';
  reason: string | null;
  updated_at: string;
}

export function isRecoveryEnvForced(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.HOOKRELAY_RECOVERY_MODE?.trim().toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'yes';
}

export function recoveryRedisKey(): string {
  return `${redisKeyPrefix()}:system:mode`;
}

export function recoveryRedisChannel(): string {
  return `${redisKeyPrefix()}:system:mode:events`;
}

function applyControlPayload(
  payload: Partial<RecoveryControlPayload> | null | undefined,
  onModeChange?: (state: SystemStateSnapshot) => void,
): void {
  if (!payload || systemState.getState().mode === 'shutting_down') return;
  if (payload.mode === 'recovery') {
    const prev = systemState.getState().mode;
    const next = systemState.markRecovery(payload.reason);
    if (prev !== next.mode) onModeChange?.(next);
  } else if (payload.mode === 'up' && !isRecoveryEnvForced()) {
    if (systemState.isRecovery()) {
      const next = systemState.markUp();
      onModeChange?.(next);
    }
  }
}

/**
 * Synchronize recovery mode state across hookrelay, ingest, and worker pods
 * via Redis key + pub/sub without touching PostgreSQL.
 * Also honors HOOKRELAY_RECOVERY_MODE=true as an always-on boot override.
 */
export async function initRecoverySync(opts: {
  onModeChange?: (state: SystemStateSnapshot) => void;
  logPrefix?: string;
} = {}): Promise<() => Promise<void>> {
  const logPrefix = opts.logPrefix ?? 'hookrelay-recovery';

  if (isRecoveryEnvForced()) {
    const snap = systemState.markRecovery('Forced by HOOKRELAY_RECOVERY_MODE environment variable');
    opts.onModeChange?.(snap);
  }

  const redis = tryGetRedis();
  if (!redis) {
    return async () => {};
  }

  try {
    const raw = await redis.get(recoveryRedisKey());
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<RecoveryControlPayload>;
      applyControlPayload(parsed, opts.onModeChange);
    }
  } catch (err) {
    console.warn(`[${logPrefix}] Could not read recovery state from Redis: ${(err as Error).message}`);
  }

  let sub: Redis | null = null;
  if (typeof redis.duplicate === 'function') {
    try {
      sub = redis.duplicate();
      const channel = recoveryRedisChannel();
      sub.on('message', (msgChannel: string, message: string) => {
        if (msgChannel !== channel) return;
        try {
          const parsed = JSON.parse(message) as Partial<RecoveryControlPayload>;
          applyControlPayload(parsed, opts.onModeChange);
        } catch {
          // Ignore malformed pub/sub message
        }
      });
      sub.on('error', (err: Error) => {
        console.warn(`[${logPrefix}] Redis recovery subscriber error: ${err.message}`);
      });
      await sub.subscribe(channel);
    } catch (err) {
      console.warn(`[${logPrefix}] Could not subscribe to Redis recovery channel: ${(err as Error).message}`);
      sub = null;
    }
  }

  return async () => {
    if (sub) {
      const active = sub;
      sub = null;
      await active.quit().catch(() => {
        active.disconnect();
      });
    }
  };
}

/**
 * Enable or disable global recovery mode immediately in this process and
 * broadcast via Redis so ingest (WAL-only) and worker pods react without PG.
 */
export async function setGlobalRecoveryMode(
  enabled: boolean,
  reason?: string | null,
): Promise<{ state: SystemStateSnapshot; propagated_via_redis: boolean }> {
  const before = systemState.getState();
  if (before.mode === 'shutting_down') {
    return { state: before, propagated_via_redis: false };
  }

  const state = enabled
    ? systemState.markRecovery(reason)
    : systemState.markUp();

  const payload: RecoveryControlPayload = {
    mode: enabled ? 'recovery' : 'up',
    reason: state.reason,
    updated_at: state.updated_at ?? new Date().toISOString(),
  };

  let propagated = false;
  const redis = tryGetRedis();
  if (redis) {
    try {
      const serialized = JSON.stringify(payload);
      await redis.set(recoveryRedisKey(), serialized);
      await redis.publish(recoveryRedisChannel(), serialized);
      propagated = true;
    } catch (err) {
      console.warn(`[hookrelay-recovery] Failed to broadcast recovery mode via Redis: ${(err as Error).message}`);
    }
  }

  return { state, propagated_via_redis: propagated };
}

/**
 * Routes that remain accessible while HookRelay is in recovery mode so
 * administrators can inspect health, control recovery, manage spool/WAL,
 * and cancel stuck PostgreSQL read queries from the UI.
 */
export function isRecoveryAllowedPath(method: string, url: string): boolean {
  const path = url.split('?')[0];

  // Always allow static dashboard SPA files and liveness/readiness probes.
  if (!path.startsWith('/api/') && !path.startsWith('/webhook/')) {
    return true;
  }

  if (path === '/api/health') return true;

  // Allow auth status/login/logout so env-admin can sign in even if PG is down.
  if (
    path === '/api/auth/me' ||
    path === '/api/auth/login' ||
    path === '/api/auth/logout'
  ) {
    return true;
  }

  // Allow system recovery & spool endpoints.
  if (
    path === '/api/system/status' ||
    path === '/api/system/recovery' ||
    path.startsWith('/api/system/recovery/') ||
    path === '/api/system/drain' ||
    path === '/api/system/resume' ||
    path.startsWith('/api/system/spool/')
  ) {
    return true;
  }

  // Explicitly block webhooks on the main API server (route traffic to isolated ingest WAL node)
  // and all non-essential dashboard/API endpoints (stats, events, diagnostics, SSE, cron, backup).
  void method;
  return false;
}
