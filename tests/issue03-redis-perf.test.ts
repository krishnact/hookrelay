import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Pool } from 'pg';
import { CircuitBreaker } from '../src/delivery/circuit-breaker.js';
import { CoalescedWakePublisher } from '../src/wake-coalescer.js';
import { clearAllL1Cache } from '../src/cache.js';
import { getUserOrganizationMemberships, invalidateUserMembershipCache } from '../src/organizations.js';

const mockRedis = {
  get: vi.fn(),
  set: vi.fn(),
  incr: vi.fn(),
  del: vi.fn(),
  hmget: vi.fn(),
  eval: vi.fn(),
  publish: vi.fn(),
};

vi.mock('../src/redis.js', () => ({
  redisKeyPrefix: () => 'hookrelay',
  tryGetRedis: () => mockRedis,
}));

describe('Redis-shared circuit breaker, wake coalescing, and membership cache (Issue 03)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAllL1Cache();
    mockRedis.get.mockResolvedValue(null);
    mockRedis.set.mockResolvedValue('OK');
    mockRedis.incr.mockResolvedValue(1);
    mockRedis.del.mockResolvedValue(1);
    mockRedis.publish.mockResolvedValue(1);
  });

  it('skips PG reads/writes on healthy closed endpoint via Redis', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
    const cb = new CircuitBreaker({ query } as unknown as Pool, { failureThreshold: 3, cooldownMs: 10_000 });

    mockRedis.hmget.mockResolvedValueOnce([null, null]);
    expect(await cb.canDeliver('ep_healthy')).toBe(true);

    mockRedis.hmget.mockResolvedValueOnce([null, null]);
    await cb.recordSuccess('ep_healthy');

    expect(query).not.toHaveBeenCalled();
    expect(mockRedis.del).not.toHaveBeenCalled();
  });

  it('trips circuit via Lua and syncs transition to PostgreSQL', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    const cb = new CircuitBreaker({ query } as unknown as Pool, { failureThreshold: 3, cooldownMs: 10_000 });

    mockRedis.eval.mockResolvedValueOnce(['open', 3, 'closed']);
    await cb.recordFailure('ep_flaky');
    await Promise.resolve();

    expect(mockRedis.eval).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toEqual(['ep_flaky', 3, 'open']);
  });

  it('blocks open circuit during cooldown and uses atomic Lua to allow one half-open probe', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    const cb = new CircuitBreaker({ query } as unknown as Pool, { failureThreshold: 3, cooldownMs: 5_000 });

    // Still inside cooldown
    mockRedis.hmget.mockResolvedValueOnce(['open', String(Date.now())]);
    expect(await cb.canDeliver('ep_open')).toBe(false);
    expect(mockRedis.eval).not.toHaveBeenCalled();

    // Past cooldown — winner transitions
    mockRedis.hmget.mockResolvedValueOnce(['open', String(Date.now() - 10_000)]);
    mockRedis.eval.mockResolvedValueOnce('transitioned');
    expect(await cb.canDeliver('ep_open')).toBe(true);
    await Promise.resolve();
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('coalesces 50 rapid wake calls into a single Redis publish', async () => {
    const publishFn = vi.fn().mockResolvedValue(1);
    const publisher = new CoalescedWakePublisher({ coalesceMs: 15, publishFn });

    for (let i = 0; i < 50; i++) {
      publisher.trigger(`evt_${i}`);
    }
    expect(publishFn).not.toHaveBeenCalled();

    await new Promise((r) => setTimeout(r, 40));
    expect(publishFn).toHaveBeenCalledTimes(1);
    expect(publishFn).toHaveBeenCalledWith('hookrelay:queue:wake', 'evt_49');
    publisher.stop();
  });

  it('caches organization memberships and invalidates on member change', async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        {
          organization_id: 'org_acme',
          organization_slug: 'acme',
          organization_name: 'Acme',
          organization_domain_id: 'acme',
          is_site_admin: 0,
          status: 'active',
          role: 'admin',
        },
      ],
      rowCount: 1,
    });
    const db = { query } as unknown as Pool;

    const m1 = await getUserOrganizationMemberships(db, 'usr_1');
    const m2 = await getUserOrganizationMemberships(db, 'usr_1');
    expect(m1).toEqual(m2);
    expect(query).toHaveBeenCalledTimes(1);

    await invalidateUserMembershipCache('usr_1');
    expect(mockRedis.incr).toHaveBeenCalledWith('hookrelay:memver:usr_1');

    await getUserOrganizationMemberships(db, 'usr_1');
    expect(query).toHaveBeenCalledTimes(2);
  });
});
