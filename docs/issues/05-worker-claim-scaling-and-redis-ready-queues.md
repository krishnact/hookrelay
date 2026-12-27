## Summary

The worker claim query in `DeliveryWorker.dispatchQueue()` (`src/delivery/worker.ts` lines 600–650) executes a window function over **all** currently due rows across active endpoints:

```sql
WITH ranked AS (
  SELECT d.id,
         ROW_NUMBER() OVER (
           PARTITION BY d.endpoint_id
           ORDER BY ...
         ) AS rn
  FROM deliveries d
  JOIN endpoints e ON d.endpoint_id = e.id
  WHERE e.active = 1
    AND ...
)
```

This works cleanly for moderate queues, because PostgreSQL uses `idx_deliveries_due_queue` (`(endpoint_id, created_at) WHERE status IN ('pending', 'retrying')`). However, if a single slow or paused endpoint accumulates 100k–1M+ pending/retrying deliveries, `ROW_NUMBER() OVER (PARTITION BY d.endpoint_id ...)` scans and sorts the entire backlog on every tick across every worker replica.

## Target Files

- `src/db/schema.ts` (partial covering index updates)
- `src/delivery/worker.ts` (`dispatchQueue`, `drainQueueUntilEmpty`)
- Optional Phase 3b: new helper `src/delivery/ready-queue.ts` (Redis per-endpoint readiness sets)

## Implementation Guide

### Step A — Low-risk PostgreSQL optimization (do first)

1. **Add a partial index aligned with due-time ordering:**

   Currently `src/db/schema.ts` line 213 has:
   ```sql
   CREATE INDEX IF NOT EXISTS idx_deliveries_due_queue ON deliveries(endpoint_id, created_at)
     WHERE status IN ('pending', 'retrying');
   ```
   Because `dispatchQueue` also filters on `first_eligible_at` and `next_retry_at`, add:
   ```sql
   CREATE INDEX IF NOT EXISTS idx_deliveries_due_ready ON deliveries(
     endpoint_id,
     (COALESCE(GREATEST(first_eligible_at, next_retry_at), created_at)),
     created_at
   )
   WHERE status IN ('pending', 'retrying') AND locked_at IS NULL;
   ```
   *(Verify with `EXPLAIN (ANALYZE, BUFFERS)` that the planner picks it over a full partition sort; adjust `firstEligibleDueSql()` in `src/delivery/delay.ts` if needed so the predicate matches the expression index.)*

2. **Use `LATERAL` per active, non-saturated endpoint instead of ranking the whole backlog:**

   Instead of scanning 500k rows for a single endpoint, select eligible endpoints first and fetch **at most `perEndpointLimit` rows per endpoint** using `CROSS JOIN LATERAL`:

   ```sql
   WITH eligible_endpoints AS (
     SELECT e.id, e.drain_policy
     FROM endpoints e
     WHERE e.active = 1
       AND (
         e.circuit_state != 'open'
         OR e.circuit_last_failure_at IS NULL
         OR e.circuit_last_failure_at <= $2::timestamptz
       )
       AND NOT (e.id = ANY($6::text[]))
   ),
   candidates AS (
     SELECT c.id, c.rn
     FROM eligible_endpoints e
     CROSS JOIN LATERAL (
       SELECT d.id, row_number() OVER () AS rn
       FROM deliveries d
       WHERE d.endpoint_id = e.id
         AND d.status IN ('pending', 'retrying')
         AND (d.first_eligible_at IS NULL OR d.first_eligible_at <= $1::timestamptz)
         AND (d.next_retry_at IS NULL OR d.next_retry_at <= $1::timestamptz)
         AND (d.locked_at IS NULL OR d.locked_at < $3::timestamptz)
       ORDER BY d.created_at ASC
       LIMIT $7
       FOR UPDATE OF d SKIP LOCKED
     ) c
   )
   SELECT id FROM candidates
   ORDER BY rn ASC
   LIMIT $4;
   ```

   - For `lifo` endpoints, run a separate small `LATERAL` branch ordered `DESC`.
   - For `random` endpoints, sample from a bounded window (e.g., `LIMIT 100` ordered by `random()`).
   - **Impact:** Work per tick is bounded by `O(active_endpoints × perEndpointLimit)` instead of `O(total_backlog)`.

3. **Separate stale lock reclamation from the hot claim path:**
   - Remove `OR d.locked_at < $3::timestamptz` from the hot `LATERAL` filter (so the partial `AND locked_at IS NULL` index stays tight and small).
   - Run a lightweight reaper query every 15–30 s using `idx_deliveries_locked` (`WHERE locked_at IS NOT NULL`) to clear locks older than `STALE_LOCK_MS`.

4. **Track `due` count cheaply in `drainQueueUntilEmpty()`:**
   - Use `EXISTS (SELECT 1 ... LIMIT 1)` instead of `COUNT(*)` when checking if more work remains.

### Step B — Optional Redis readiness sets (for extreme scale, >1k active endpoints / multi-million backlogs)

If PostgreSQL claim latency stays elevated after Step A:
- Maintain a Redis Sorted Set per endpoint (`${prefix}:ready:${endpointId}`, score = `eligibleAtMs`, member = `deliveryId`) and a set of active endpoints (`${prefix}:ready_endpoints`).
- On insert/retry deferral: `ZADD` to `ready:${endpointId}` and `SADD` to `ready_endpoints`.
- On claim: `ZRANGEBYSCORE -inf NOW LIMIT 0 N` + atomic `ZREM` to fetch candidate IDs, then verify/claim only those IDs in PostgreSQL (`WHERE id = ANY($1::text[]) AND status IN ('pending','retrying') FOR UPDATE SKIP LOCKED`).
- Keep a periodic PG reconciliation sweep (e.g. every 30 s) so PostgreSQL remains the single source of truth if Redis restarts or flushes.

## Edge Cases & Safety

- **Fairness across endpoints:** `ORDER BY rn ASC` preserves round-robin fairness so one noisy endpoint cannot starve others.
- **Drain policy fidelity:** Preserve exact behavior for `'fifo'`, `'lifo'`, and `'random'` endpoints.
- **Batch endpoints:** Ensure `perEndpointLimit >= max(batch_size, availableSlots)` (or fetch `endpoint.batch_size` when configured) so batch endpoints still fill full batches in one tick.
- **Migration safety:** In production DBs with large `deliveries` tables, create new indexes with `CREATE INDEX CONCURRENTLY`.

## Verification

- Seed 100k pending rows on one slow endpoint and 10 rows on a healthy endpoint:
  - Verify `EXPLAIN (ANALYZE, BUFFERS)` shows index scan / bounded row reads (no full sort of 100k rows).
  - Verify healthy endpoint deliveries are still claimed immediately in the next tick.
- Verify FIFO, LIFO, random, batching, and stale-lock reaper behavior with existing worker tests.
