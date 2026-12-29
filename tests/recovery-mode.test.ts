import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { systemState, systemStateEvents } from '../src/system-state.js';
import { isRecoveryAllowedPath, isRecoveryEnvForced, setGlobalRecoveryMode } from '../src/recovery-mode.js';
import { systemRoutes } from '../src/api/system.js';

describe('recovery mode', () => {
  let app: FastifyInstance | null = null;
  const origEnv = process.env.HOOKRELAY_RECOVERY_MODE;

  beforeEach(() => {
    delete process.env.HOOKRELAY_RECOVERY_MODE;
    systemState.reset();
  });

  afterEach(async () => {
    if (origEnv === undefined) delete process.env.HOOKRELAY_RECOVERY_MODE;
    else process.env.HOOKRELAY_RECOVERY_MODE = origEnv;
    if (app) {
      await app.close();
      app = null;
    }
    systemState.reset();
  });

  it('transitions systemState to recovery and emits mode:changed', () => {
    const events: string[] = [];
    const listener = (snap: { mode: string }, prev: string) => {
      events.push(`${prev}->${snap.mode}`);
    };
    systemStateEvents.on('mode:changed', listener);
    try {
      const snap = systemState.markRecovery('PG overloaded');
      expect(snap.mode).toBe('recovery');
      expect(snap.recovery_mode).toBe(true);
      expect(snap.accepting_traffic).toBe(false);
      expect(systemState.isRecovery()).toBe(true);
      expect(systemState.isReady()).toBe(false);

      const up = systemState.markUp();
      expect(up.mode).toBe('up');
      expect(up.recovery_mode).toBe(false);
      expect(events).toEqual(['up->recovery', 'recovery->up']);
    } finally {
      systemStateEvents.off('mode:changed', listener);
    }
  });

  it('detects HOOKRELAY_RECOVERY_MODE env override', () => {
    expect(isRecoveryEnvForced({})).toBe(false);
    expect(isRecoveryEnvForced({ HOOKRELAY_RECOVERY_MODE: 'true' })).toBe(true);
    expect(isRecoveryEnvForced({ HOOKRELAY_RECOVERY_MODE: '1' })).toBe(true);
    expect(isRecoveryEnvForced({ HOOKRELAY_RECOVERY_MODE: 'false' })).toBe(false);
  });

  it('allowlists only recovery essentials and blocks non-essential APIs and main webhooks', () => {
    expect(isRecoveryAllowedPath('GET', '/healthz')).toBe(true);
    expect(isRecoveryAllowedPath('GET', '/readyz')).toBe(true);
    expect(isRecoveryAllowedPath('GET', '/api/health')).toBe(true);
    expect(isRecoveryAllowedPath('GET', '/api/auth/me')).toBe(true);
    expect(isRecoveryAllowedPath('POST', '/api/auth/login')).toBe(true);
    expect(isRecoveryAllowedPath('POST', '/api/auth/logout')).toBe(true);
    expect(isRecoveryAllowedPath('GET', '/api/system/status')).toBe(true);
    expect(isRecoveryAllowedPath('POST', '/api/system/recovery')).toBe(true);
    expect(isRecoveryAllowedPath('GET', '/api/system/recovery/pg-activity')).toBe(true);
    expect(isRecoveryAllowedPath('POST', '/api/system/recovery/pg-cancel')).toBe(true);
    expect(isRecoveryAllowedPath('POST', '/api/system/spool/clear-rejected')).toBe(true);
    expect(isRecoveryAllowedPath('GET', '/assets/index.js')).toBe(true);

    expect(isRecoveryAllowedPath('GET', '/api/stats')).toBe(false);
    expect(isRecoveryAllowedPath('GET', '/api/events?page=1')).toBe(false);
    expect(isRecoveryAllowedPath('GET', '/api/diagnostics')).toBe(false);
    expect(isRecoveryAllowedPath('GET', '/api/stream')).toBe(false);
    expect(isRecoveryAllowedPath('POST', '/webhook/default/default/stripe')).toBe(false);
  });

  it('skips deliveries queue count scan while in recovery mode and supports pg-activity/pg-cancel', async () => {
    const seenSql: string[] = [];
    const dbQuery = vi.fn(async (sql: string) => {
      seenSql.push(sql);
      if (sql.includes('FROM pg_stat_activity') && sql.includes('pg_cancel_backend')) {
        return { rows: [{ pid: 227, signaled: true }] };
      }
      if (sql.includes('FROM pg_stat_activity') && sql.includes('pg_terminate_backend')) {
        return { rows: [{ pid: 228, signaled: true }] };
      }
      if (sql.includes('FROM pg_stat_activity')) {
        return {
          rows: [{
            pid: 227,
            state: 'active',
            wait_event_type: 'IO',
            wait_event: 'DataFileRead',
            backend_type: 'client backend',
            duration_ms: 12000,
            query: 'SELECT COUNT(*) FROM deliveries',
          }],
        };
      }
      return { rows: [{ '?column?': 1 }] };
    });

    app = Fastify();
    app.decorate('db', { query: dbQuery } as any);
    app.decorate('rateLimiter', {
      getStatus: () => ({ backend: 'redis', redis_configured: true, redis_connected: true, key_prefix: 'hookrelay:rl' }),
    } as any);
    app.decorate('getInFlightCount', () => 0);
    app.addHook('onRequest', async (req) => {
      (req as any).authUser = { id: 'env:admin', is_env_admin: true, is_site_admin_org: true, role: 'admin', org_role: 'super_admin' };
    });
    await app.register(systemRoutes, { prefix: '/api/system' });
    await app.ready();

    const enableRes = await app.inject({
      method: 'POST',
      url: '/api/system/recovery',
      payload: { enabled: true, reason: 'IO storm' },
    });
    expect(enableRes.statusCode).toBe(200);
    expect(enableRes.json().status).toBe('recovery');
    expect(enableRes.json().system.recovery_mode).toBe(true);
    expect(seenSql.some((s) => s.includes('FROM deliveries'))).toBe(false);

    const activityRes = await app.inject({ method: 'GET', url: '/api/system/recovery/pg-activity' });
    expect(activityRes.statusCode).toBe(200);
    expect(activityRes.json().postgres_reachable).toBe(true);
    expect(activityRes.json().queries[0].pid).toBe(227);

    const cancelAllRes = await app.inject({
      method: 'POST',
      url: '/api/system/recovery/pg-cancel',
      payload: { cancel_all_reads: true },
    });
    expect(cancelAllRes.statusCode).toBe(200);
    expect(cancelAllRes.json()).toEqual({ ok: true, method: 'cancel', count: 1, cancelled_pids: [227] });
    const cancelSql = seenSql.find((s) => s.includes('pg_cancel_backend'));
    expect(cancelSql).toContain("backend_type = 'client backend'");
    expect(cancelSql).toContain("state = 'active'");
    expect(cancelSql).toContain('INSERT|UPDATE|DELETE');

    const terminateRes = await app.inject({
      method: 'POST',
      url: '/api/system/recovery/pg-cancel',
      payload: { pid: 228, force_terminate: true },
    });
    expect(terminateRes.statusCode).toBe(200);
    expect(terminateRes.json()).toEqual({ ok: true, method: 'terminate', count: 1, cancelled_pids: [228] });

    const disableRes = await app.inject({
      method: 'POST',
      url: '/api/system/recovery',
      payload: { enabled: false },
    });
    expect(disableRes.statusCode).toBe(200);
    expect(disableRes.json().status).toBe('ok');
  });

  it('refuses to exit recovery mode when HOOKRELAY_RECOVERY_MODE is forced', async () => {
    process.env.HOOKRELAY_RECOVERY_MODE = 'true';
    await setGlobalRecoveryMode(true, 'env forced');

    app = Fastify();
    app.decorate('db', { query: async () => ({ rows: [{ '?column?': 1 }] }) } as any);
    app.decorate('rateLimiter', {
      getStatus: () => ({ backend: 'redis', redis_configured: true, redis_connected: true, key_prefix: 'hookrelay:rl' }),
    } as any);
    app.decorate('getInFlightCount', () => 0);
    await app.register(systemRoutes, { prefix: '/api/system' });
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/api/system/recovery',
      payload: { enabled: false },
    });
    expect(res.statusCode).toBe(409);
  });
});
