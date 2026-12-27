## Summary

Both `SegmentedWal.defaultDrainToPostgres()` (`src/ingestion/wal.ts`) and `WebhookSpool.defaultDrainToPostgres()` (`src/ingestion/spool.ts`) currently process **one event per PostgreSQL transaction**. Under burst ingestion, every single webhook triggers:

1. `SELECT` workspace (`workspaces`)
2. `SELECT` source (`sources`)
3. `BEGIN` / `INSERT INTO events` / route lookup / `INSERT INTO deliveries` / `pg_notify('hookrelay_queue_wake', ...)` / `COMMIT`
4. `notifyDashboardEventNew(...)` + SSE broadcast
5. Per-record checkpoint persistence (WAL) or per-file unlink/fsync overhead (spool)

Micro-batching 50–200 verified records per drain cycle collapses transaction, fsync/checkpoint, and `pg_notify` overhead by an order of magnitude while keeping crash safety and idempotency intact.

## Target Files

- `src/ingestion/wal.ts` (`SegmentedWal`, `defaultDrainToPostgres`, drain loop, `persistCheckpoint`)
- `src/ingestion/spool.ts` (`WebhookSpool`, `defaultDrainToPostgres`, drain loop)
- `src/delivery/pool-routing.ts` (`routeCommonPoolEvent` — optional batched insert helper for matched deliveries)
- `src/routing.ts` (already uses batched `unnest()` in `insertRouteDeliveries()`)

## Current Bottlenecks

- `src/ingestion/wal.ts` lines 943–1095:
  - Performs workspace lookup, source lookup, `withTransaction(...)`, single-row `INSERT INTO events`, `pg_notify('hookrelay_queue_wake', envelope.event_id)`, and `notifyDashboardEventNew(...)` for every envelope.
- `src/ingestion/spool.ts` lines 794–920:
  - Mirrors the same per-event transaction pattern; already has `drainBatchSize` (default `500`) for listing files, but still commits one event at a time.
- `src/delivery/pool-routing.ts` lines 206–250:
  - Inserts one `events` row per target workspace and loops `INSERT INTO deliveries` one endpoint at a time.

## Implementation Guide

### 1. Define a batch drain handler interface

Add an optional batch handler alongside the single-record handler so existing unit tests and custom handlers keep working:

```ts
export type DrainOutcome = 'accepted' | 'rejected';
export type WalBatchDrainHandler = (envelopes: SpoolEnvelope[]) => Promise<DrainOutcome[]>;
```

Make batch size and max wait configurable via env vars:

- `WAL_DRAIN_BATCH_SIZE` (default `100`, range `1..500`)
- `SPOOL_DRAIN_BATCH_SIZE` (default `100`, range `1..500`)

### 2. Pre-validate and resolve metadata per batch

For a batch of envelopes `[e1, e2, ..., eN]`:

1. Decode `body_base64` once per envelope and parse JSON once (pairs well with Issue #4).
2. Deduplicate unique `workspace_slug` keys and resolve all workspaces in one query (or via the Redis/L1 cache from Issue #2):
   ```sql
   SELECT id, slug, organization_id
   FROM workspaces
   WHERE LOWER(id) = ANY($1::text[])
      OR (organization_id = 'org_default' AND LOWER(slug) = ANY($1::text[]));
   ```
3. Deduplicate unique `(workspace_id, source_name)` pairs and fetch active sources in one query using `unnest($1::text[], $2::text[])`.
4. Run `allow_get`, rate-limiter checks (`this.rateLimiter.consume`), signature verification (`provider.verify`), and `extractEventType` per envelope.
   - Rejected envelopes are marked `'rejected'` and appended to `rejected.log` (WAL) or moved to `rejected/` (spool) **without aborting the rest of the batch**.

### 3. Batch `INSERT INTO events` inside a single transaction

For all accepted envelopes in the batch, execute one `unnest()` insert with `ON CONFLICT (id) DO NOTHING RETURNING id`:

```sql
INSERT INTO events (
  id, organization_id, workspace_id, source_id, event_type,
  headers, body, query, content_type, signature_valid, auth_token_valid, received_at
)
SELECT * FROM unnest(
  $1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
  $6::text[], $7::text[], $8::text[], $9::text[], $10::smallint[],
  $11::smallint[], $12::timestamptz[]
)
ON CONFLICT (id) DO NOTHING
RETURNING id;
```

Only dispatch deliveries for IDs present in `RETURNING id` (preserves idempotency across crash/replay!).

### 4. Dispatch deliveries and coalesce notifications

- For standard workspace events: call `loadSourceRoutes()` (cached) + `dispatchEventDeliveries()` per newly inserted event, or group deliveries across routes that have no routing hook/transform into a single `insertRouteDeliveries()` call.
- For common-pool events (`source.visibility === 'pool'`): batch the `INSERT INTO deliveries` inside `routeCommonPoolEvent()` using `unnest()` instead of looping row-by-row.
- At the end of the transaction:
  - Emit **one** `SELECT pg_notify('hookrelay_queue_wake', $1)` if total `deliveryCount > 0`.
  - After `COMMIT`:
    - Emit **one** `deliveryEvents.emit('queue:wake')`.
    - Deduplicate `(workspace.slug, workspace.organization_id)` pairs for `notifyDashboardEventNew(...)`.
    - Advance the WAL checkpoint **once** to the offset after the last envelope in the batch (only after both the DB commit and `rejected.log` append succeed).

### 5. Partial-failure fallback

If a batch transaction throws a PostgreSQL **data/constraint error** (not a connection/transient outage):

- Log a warning and fall back to draining that batch one-by-one so a single malformed record cannot poison 99 valid records.
- For transient errors (e.g. `ECONNREFUSED`, `57P01`, deadlock `40P01`), keep existing exponential backoff and retry the whole batch safely (relies on `ON CONFLICT (id) DO NOTHING`).

## Edge Cases & Safety

- **Checkpoint safety (WAL):** Never advance `wal.checkpoint` past an envelope until it is either committed to PostgreSQL or durably written to `rejected.log`.
- **Rate limit order:** Check `this.rateLimiter.consume(...)` only for envelopes that pass workspace/source lookup so unknown sources do not burn Redis ops.
- **Memory bound:** Cap total buffered payload bytes per drain batch (e.g., `16 MB`) in addition to record count (`100`) so a burst of 1 MB webhooks does not spike heap usage.
- **Common pool idempotency:** Replaying an already-inserted pool event returns 0 rows from `RETURNING id`, preventing duplicate fan-out copies to target organizations.

## Verification & Benchmarks

- Unit tests:
  - Mixed batch of valid, invalid-signature, unknown-source, and duplicate-ID envelopes: valid commit once, invalid go to `rejected`, duplicates are skipped.
  - Forced DB constraint error on 1 envelope triggers single-row fallback and accepts the other N-1 envelopes.
  - WAL checkpoint advances once per committed batch and does not advance on rollback.
- Benchmark:
  - Run `examples/stressTest` against a local Docker Compose stack before/after and compare events/sec drained, PG TPS, and `fsync_batches_total` / checkpoint writes.
