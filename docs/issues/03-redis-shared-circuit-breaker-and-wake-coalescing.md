## Summary

Three cross-process coordination paths still rely heavily on PostgreSQL instead of Redis:

1. **Circuit breaker (`src/delivery/circuit-breaker.ts`):** Every delivery attempt executes `SELECT circuit_state, circuit_last_failure_at FROM endpoints WHERE id = $1` and `UPDATE endpoints SET ...` on success/failure. This hits PostgreSQL on the hottest worker loop even when an endpoint is healthy and closed.
2. **Wake notifications (`src/ingestion/wal.ts`, `src/ingestion/spool.ts`, `src/delivery/worker.ts`):** Every committed event calls `pg_notify('hookrelay_queue_wake', event_id)`. Under high burst rates across multiple ingest and worker pods, PostgreSQL `LISTEN/NOTIFY` serializes notification queues and holds global locks.
3. **Auth organization & membership lookups (`src/auth.ts`, `src/organizations.ts`):** Authenticated API/dashboard requests query `organizations` and `organization_memberships` on every request.

## Target Files

- `src/delivery/circuit-breaker.ts`
- `src/delivery/worker.ts` (`startPgListener`, `wake`, `processBatch`)
- `src/ingestion/wal.ts` and `src/ingestion/spool.ts` (`pg_notify` callers)
- `src/auth.ts` and `src/organizations.ts`
- `src/api/admin.ts` and `src/api/organizations.ts` (invalidation on membership/role/status changes)

## Implementation Guide

### 1. Redis-backed circuit breaker with DB fallback

Keep the PostgreSQL columns (`circuit_state`, `circuit_failure_count`, `circuit_last_failure_at`) as the durable snapshot shown in the Dashboard, while serving hot checks/updates from Redis when `tryGetRedis()` is available:

- Key format per endpoint:
  - `${prefix}:cb:${endpointId}` (Redis Hash with `state`, `failures`, `last_failure_at`)
  - TTL: e.g. `Math.max(cooldownMs * 4, 300_000)` ms so idle healthy endpoints consume no Redis memory.
- Hot path:
  - `canDeliver(endpointId)`: single `HMGET state last_failure_at`. If missing (cache cold or healthy endpoint expired), treat as `'closed'` (`true`) without querying PG. If `'open'` and cooldown elapsed, atomically transition to `'half-open'` with a small Lua script (so only one probe fires across all worker pods!).
  - `recordSuccess(endpointId)`: if previous state was `'closed'` with `failures === 0` (common case), **skip both Redis write and PG UPDATE**. Only write when transitioning back from `'half-open'`/`'open'` or resetting non-zero failures.
  - `recordFailure(endpointId)`: atomic Lua increment of `failures`, update `last_failure_at`, trip to `'open'` when `state === 'half-open' || failures >= threshold`, and asynchronously persist state changes to PostgreSQL so the Dashboard UI stays accurate.
- Fallback: when Redis is unavailable, keep the existing PostgreSQL queries unchanged.

### 2. Coalesced Redis Pub/Sub wake notifications

When Redis is connected:

- Replace per-event `pg_notify('hookrelay_queue_wake', eventId)` with a coalesced Redis publisher:
  - Track a process-local `wakePending` flag; coalesce wakes within a short window (e.g. `10–25 ms`) using `setTimeout` and publish a single message to `${prefix}:queue:wake`.
  - Worker pods subscribe on a dedicated Redis subscriber client (note: `ioredis` connections in subscribe mode cannot run regular commands).
- Keep `LISTEN hookrelay_queue_wake` as fallback when Redis is not configured, and keep `hookrelay_settings_updated` / `KAFKA_REPLY_NOTIFY_CHANNEL` on PG `LISTEN/NOTIFY` since they are rare admin events.
- Similarly coalesce `pg_notify('hookrelay_delivery_update', ...)` / dashboard SSE wake signals so bursts emit at most ~10–20 UI refreshes/sec instead of hundreds.

### 3. Short-TTL cache for `organizations` and `organization_memberships`

In `src/organizations.ts` / `src/auth.ts`:
- Cache active membership lists per `user_id` under `${prefix}:mem:${userId}:${ver}` (Redis TTL `30 s`, L1 TTL `5 s`) and organization summaries under `${prefix}:org:${orgId}:${ver}`.
- Invalidate immediately when:
  - A member is added, role-changed, suspended, or removed.
  - An invitation is accepted.
  - An organization's `status`, `domain_id`, `slug`, `name`, or `transform_mode` is updated.
- **Security note:** Never cache `impersonation` state across requests—always validate impersonation token/session state and expiry directly from the signed session/DB record, and ensure suspending an organization or revoking a member triggers immediate invalidation.

## Edge Cases & Safety

- **Redis disconnect:** Circuit breaker must degrade gracefully to PostgreSQL or allow-through (configurable; default DB fallback) without crashing worker ticks.
- **Half-open thundering herd:** Use a Lua script in Redis so only **one** worker transitions `open -> half-open` per cooldown window; others wait for the probe result.
- **Dashboard accuracy:** Persist circuit breaker transitions (`closed -> open`, `open -> half-open`, `half-open -> closed`) to PostgreSQL immediately so endpoint health badges reflect live state.

## Verification

- Unit tests with mocked Redis:
  - Healthy closed endpoint triggers zero PG writes on `recordSuccess`.
  - Failure threshold trips circuit in Redis and syncs `'open'` to PG.
  - Only one concurrent `canDeliver()` caller transitions `'open'` -> `'half-open'`.
  - Membership/org suspension immediately invalidates cached auth context.
  - Coalesced wake publisher sends 1 publish for 50 rapid wake calls inside the coalesce window.
