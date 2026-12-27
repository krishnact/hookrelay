import type { Pool, PoolClient } from 'pg';
import { redisKeyPrefix, tryGetRedis } from './redis.js';

type Queryable = Pool | PoolClient;

const DEFAULT_WAKE_COALESCE_MS = 15;

export function wakeChannelName(): string {
  return `${redisKeyPrefix()}:queue:wake`;
}

function getCoalesceMs(): number {
  const raw = process.env.WAKE_COALESCE_MS;
  if (raw === undefined || raw === '') return DEFAULT_WAKE_COALESCE_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_WAKE_COALESCE_MS;
  return Math.max(0, Math.min(200, parsed));
}

export class CoalescedWakePublisher {
  private timer: NodeJS.Timeout | null = null;
  private pending = false;
  private lastPayload = '';
  private readonly coalesceMs: number;
  private readonly publishFn?: (channel: string, message: string) => Promise<unknown>;

  constructor(options: {
    coalesceMs?: number;
    publishFn?: (channel: string, message: string) => Promise<unknown>;
  } = {}) {
    this.coalesceMs = options.coalesceMs ?? getCoalesceMs();
    this.publishFn = options.publishFn;
  }

  trigger(payload = 'wake'): void {
    this.lastPayload = payload;
    if (this.pending) return;
    this.pending = true;

    const flush = (): void => {
      this.timer = null;
      this.pending = false;
      const msg = this.lastPayload || 'wake';
      const channel = wakeChannelName();
      if (this.publishFn) {
        void this.publishFn(channel, msg).catch(() => {});
        return;
      }
      const redis = tryGetRedis();
      if (redis) {
        void redis.publish(channel, msg).catch(() => {});
      }
    };

    if (this.coalesceMs <= 0) {
      queueMicrotask(flush);
    } else {
      this.timer = setTimeout(flush, this.coalesceMs);
      this.timer.unref?.();
    }
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = false;
  }
}

const sharedWakePublisher = new CoalescedWakePublisher();

export function publishCoalescedQueueWake(payload = 'wake'): boolean {
  const redis = tryGetRedis();
  if (!redis) return false;
  sharedWakePublisher.trigger(payload);
  return true;
}

/**
 * Notify workers that queued deliveries are ready.
 * Uses coalesced Redis Pub/Sub when Redis is connected; falls back to pg_notify otherwise.
 */
export async function notifyQueueWake(db: Queryable, payload: string): Promise<void> {
  if (publishCoalescedQueueWake(payload)) {
    return;
  }
  await db.query("SELECT pg_notify('hookrelay_queue_wake', $1)", [payload]);
}
