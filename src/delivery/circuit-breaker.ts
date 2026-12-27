import type { Pool } from 'pg';
import type { CircuitState } from '../types/index.js';
import { redisKeyPrefix, tryGetRedis } from '../redis.js';

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
}

// Atomically transition 'open' -> 'half-open' when cooldown elapsed so only one worker probes.
const TRY_HALF_OPEN_LUA = `
local state = redis.call('HGET', KEYS[1], 'state')
if state ~= 'open' then
  return state or 'missing'
end
local last = tonumber(redis.call('HGET', KEYS[1], 'last_failure_at') or '0')
local now = tonumber(ARGV[1])
local cooldown = tonumber(ARGV[2])
if (now - last) >= cooldown then
  redis.call('HSET', KEYS[1], 'state', 'half-open')
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[3]))
  return 'transitioned'
end
return 'open'
`;

// Atomically increment failures and trip circuit to 'open' when threshold reached or half-open failed.
const RECORD_FAILURE_LUA = `
local key = KEYS[1]
local now = ARGV[1]
local threshold = tonumber(ARGV[2])
local ttlMs = tonumber(ARGV[3])
local prevState = redis.call('HGET', key, 'state') or 'closed'
local failures = redis.call('HINCRBY', key, 'failures', 1)
redis.call('HSET', key, 'last_failure_at', now)
local nextState = prevState
if prevState == 'half-open' or failures >= threshold then
  nextState = 'open'
end
redis.call('HSET', key, 'state', nextState)
redis.call('PEXPIRE', key, ttlMs)
return { nextState, failures, prevState }
`;

export class CircuitBreaker {
  private db: Pool;
  private failureThreshold = 5;
  private cooldownMs = 60000;

  constructor(db: Pool, options: CircuitBreakerOptions = {}) {
    this.db = db;
    this.configure(options);
  }

  configure(options: CircuitBreakerOptions): void {
    if (options.failureThreshold !== undefined) {
      this.failureThreshold = options.failureThreshold;
    }
    if (options.cooldownMs !== undefined) {
      this.cooldownMs = options.cooldownMs;
    }
  }

  private redisKey(endpointId: string): string {
    return `${redisKeyPrefix()}:cb:${endpointId}`;
  }

  private redisTtlMs(): number {
    return Math.max(this.cooldownMs * 4, 300_000);
  }

  async canDeliver(endpointId: string): Promise<boolean> {
    const redis = tryGetRedis();
    if (redis) {
      try {
        const key = this.redisKey(endpointId);
        const [state, lastFailureRaw] = await redis.hmget(key, 'state', 'last_failure_at');
        if (!state || state === 'closed' || state === 'half-open') {
          return true;
        }
        if (state === 'open') {
          const lastFailure = Number(lastFailureRaw || 0);
          if (Date.now() - lastFailure < this.cooldownMs) {
            return false;
          }
          const result = await redis.eval(
            TRY_HALF_OPEN_LUA,
            1,
            key,
            String(Date.now()),
            String(this.cooldownMs),
            String(this.redisTtlMs()),
          );
          if (result === 'transitioned') {
            void this.db
              .query(
                "UPDATE endpoints SET circuit_state = 'half-open' WHERE id = $1 AND circuit_state = 'open'",
                [endpointId],
              )
              .catch(() => {});
            return true;
          }
          return result !== 'open';
        }
      } catch {
        // Fall through to PostgreSQL on Redis error
      }
    }

    const res = await this.db.query<{
      circuit_state: CircuitState;
      circuit_last_failure_at: Date | string | null;
    }>(
      'SELECT circuit_state, circuit_last_failure_at FROM endpoints WHERE id = $1',
      [endpointId],
    );

    const row = res.rows[0];
    if (!row) return false;

    if (row.circuit_state === 'closed' || row.circuit_state === 'half-open') {
      return true;
    }

    if (row.circuit_state === 'open' && row.circuit_last_failure_at) {
      const lastFailure =
        row.circuit_last_failure_at instanceof Date
          ? row.circuit_last_failure_at.getTime()
          : Date.parse(row.circuit_last_failure_at);
      if (Date.now() - lastFailure >= this.cooldownMs) {
        await this.db.query(
          "UPDATE endpoints SET circuit_state = 'half-open' WHERE id = $1 AND circuit_state = 'open'",
          [endpointId],
        );
        return true;
      }
    }

    return false;
  }

  async recordSuccess(endpointId: string): Promise<void> {
    const redis = tryGetRedis();
    if (redis) {
      try {
        const key = this.redisKey(endpointId);
        const [state, failuresRaw] = await redis.hmget(key, 'state', 'failures');
        const failures = Number(failuresRaw || 0);
        // Common healthy path: no Redis write and no PostgreSQL UPDATE needed.
        if (!state || (state === 'closed' && failures === 0)) {
          return;
        }
        await redis.del(key);
        void this.db
          .query(
            `UPDATE endpoints
             SET circuit_state = 'closed',
                 circuit_failure_count = 0,
                 circuit_last_failure_at = NULL
             WHERE id = $1`,
            [endpointId],
          )
          .catch(() => {});
        return;
      } catch {
        // Fall through to PostgreSQL on Redis error
      }
    }

    await this.db.query(
      `UPDATE endpoints
       SET circuit_state = 'closed',
           circuit_failure_count = 0,
           circuit_last_failure_at = NULL
       WHERE id = $1`,
      [endpointId],
    );
  }

  async recordFailure(endpointId: string): Promise<void> {
    const redis = tryGetRedis();
    if (redis) {
      try {
        const key = this.redisKey(endpointId);
        const evalResult = (await redis.eval(
          RECORD_FAILURE_LUA,
          1,
          key,
          String(Date.now()),
          String(this.failureThreshold),
          String(this.redisTtlMs()),
        )) as [string, number, string];
        const nextState = String(evalResult?.[0] ?? 'closed');
        const failures = Number(evalResult?.[1] ?? 1);
        const prevState = String(evalResult?.[2] ?? 'closed');
        // Always sync transitions (and initial failure) to PostgreSQL so Dashboard stays accurate.
        if (nextState !== prevState || failures === 1) {
          void this.db
            .query(
              `UPDATE endpoints
               SET circuit_failure_count = $2,
                   circuit_last_failure_at = NOW(),
                   circuit_state = $3
               WHERE id = $1`,
              [endpointId, failures, nextState],
            )
            .catch(() => {});
        }
        return;
      } catch {
        // Fall through to PostgreSQL on Redis error
      }
    }

    await this.db.query(
      `UPDATE endpoints
       SET circuit_failure_count = circuit_failure_count + 1,
           circuit_last_failure_at = NOW(),
           circuit_state = CASE
             WHEN circuit_state = 'half-open' OR circuit_failure_count + 1 >= $2 THEN 'open'
             ELSE circuit_state
           END
       WHERE id = $1`,
      [endpointId, this.failureThreshold],
    );
  }
}
