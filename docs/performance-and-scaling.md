# Performance & Scaling Guide

[Back to documentation index](./README.md) · [Back to README](../README.md)

HookRelay is built as a **durable** webhook gateway: every accepted event is fsync'd to disk with SHA-256 verification before returning `202`, persisted to PostgreSQL, routed through Redis-cached metadata, and delivered with full retry and audit history.

In practice, **PostgreSQL IOPS, shared disk contention, receiver latency, and concurrency settings** become the bottleneck long before Node.js runtime speed does. This guide covers how to read your bottleneck and scale systematically—from free configuration changes up to dedicated hardware for PostgreSQL, Redis, and ingest nodes.

---

## Reference Baseline

Measured on a single **UpCloud VPS (4 vCPU, 8 GB RAM)** running the full Docker Compose stack (API, ingest, workers, PostgreSQL 19, Redis 7, and WAL on the same disk):

| Workload | Throughput | Notes |
|---|---|---|
| **Ingestion** | ~300 events/sec | Accepting and durably persisting incoming webhooks |
| **Queue drain (delivery)** | ~150 events/sec | Load balancing across two endpoints, no payload transformation |

In a 15-minute sustained run: **119,486 webhooks received, 119,489 / 119,490 deliveries (100%), 0 dead letters**.

To put that in context, **150 events/sec sustained ≈ 13M webhooks/day (≈ 390M/month)**.

![15-minute load test on UpCloud 4 vCPU / 8 GB RAM VPS](./images/benchmark-4vcpu-8gb.png)

Use [`examples/stressTest`](../examples/stressTest/README.md) to benchmark your own hardware and payload shape.

---

## How to Spot Your Bottleneck First

Run `docker stats` alongside a load test and check the Dashboard **Pending Queue** card (as a **Site Admin** to see `WAL` and `Spool` depth):

| Symptom | Likely Bottleneck | First Action |
|---|---|---|
| `WAL` bytes climbing, `Pending Queue` small | Drain into PostgreSQL (`ingest` drainer or DB writes) | Dedicated disk/host for Postgres, tune `WAL_DRAIN_BATCH_SIZE`, check PG disk IOPS |
| `Pending Queue` climbing, `WAL` near `0 B` | Delivery workers or slow receivers | Raise `Parallel Concurrency` + `max_in_flight`, scale `worker` replicas |
| `postgres` CPU or disk I/O pegged | DB writes, WAL/TOAST churn, or autovacuum lag | Set `ATTEMPT_BODY_STORAGE_MODE=failed_only`, move Postgres to dedicated hardware/NVMe |
| `worker` near 100% of 1 vCPU | Single Node.js event loop saturated | Increase `WORKER_REPLICAS` or add [remote workers](./remote-workers.md) |
| Both `worker` and `postgres` low CPU | Receiver latency or in-flight cap | Raise **Parallel Concurrency** (default `25`) and per-endpoint `max_in_flight` |

---

## Scaling Ladder (Cheapest Win → Largest Scale)

### 1. Tune settings on your existing hardware

These changes require no extra servers and often unlock substantial headroom immediately:

- **Raise global `Parallel Concurrency` together with `max_in_flight`:**
  Per-endpoint `max_in_flight` is clamped to global `Parallel Concurrency` (`Math.min(endpointMaxInFlight, settings.concurrency)` in `src/delivery/worker.ts`), which **defaults to `25`**. Raising an endpoint's `max_in_flight` to `50` has no effect unless **Administration → Platform Settings → Worker & Circuit → Parallel Concurrency** is also raised (e.g., `100`–`200`).
- **Reduce `delivery_attempts` body storage on `2xx` responses:**
  By default, HookRelay stores up to 1 MB of request and response bodies for every attempt, including routine successes. Under **Administration → Platform Settings → Worker & Circuit → Delivery Attempt Body Storage** (or via env vars):
  ```env
  ATTEMPT_BODY_STORAGE_MODE=failed_only
  ATTEMPT_SUCCESS_BODY_LIMIT=0
  ATTEMPT_FAILURE_BODY_LIMIT=1000000
  ATTEMPT_STORE_REQUEST_BODY_ON_SUCCESS=false
  ```
  *(Original inbound payloads remain safely stored in `events.body`.)*
- **Batch deliveries where receivers support it:**
  Configuring `batch_size` and `batch_window_ms` on an endpoint drastically reduces outbound HTTP handshakes, TLS overhead, and per-event completion writes.
- **Avoid unintentional fan-out:**
  Keep the `default` router disabled (`active = 0`) unless you want every new source to fan out to every new endpoint (new workspaces/organizations now start with `default` disabled).
- **Keep transform sandboxes efficient:**
  Use `vm-pool` transform mode for trusted organizations (reuses VM contexts per batch instead of allocating fresh ones), and avoid setting `dedupe_key` on high-volume flows that don't require deduplication (each `dedupe_key` executes a `DELETE` + `INSERT` against `router_dedupe_keys`).
- **Tune micro-batch drain sizes (optional):**
  `WAL_DRAIN_BATCH_SIZE` and `SPOOL_DRAIN_BATCH_SIZE` default to `100` (range `1..500`). Slightly larger batches (e.g., `200`) lower transaction overhead during bursts.

---

### 2. Scale `worker` and `ingest` horizontally

Because API, `ingest`, and `worker` are already decoupled processes:

- **More delivery workers:**
  ```bash
  docker compose up -d --scale worker=4
  ```
  Or run workers on separate machines ([Remote workers](./remote-workers.md)). Workers coordinate safely via `FOR UPDATE OF d SKIP LOCKED` with bounded per-endpoint `LATERAL` index scans, Redis-shared circuit breakers, and coalesced Redis Pub/Sub wake notifications.
- **More ingest nodes:**
  Run multiple `ingest` instances behind a load balancer (e.g., [Caddy](./deployment-caddy.md)). Give **each** `ingest` node its own **local** `WAL_DIR` on fast storage—never share a `WAL_DIR` between nodes.

---

### 3. Dedicate separate hardware for PostgreSQL and Redis

Yes — moving PostgreSQL and Redis off the single all-in-one VPS is one of the highest-impact upgrades you can make:

| Tier | Recommended Hardware / Isolation | Why It Helps |
|---|---|---|
| **PostgreSQL (highest impact)** | Dedicated server or managed Postgres with fast **NVMe SSDs** (high IOPS) and generous RAM | Eliminates CPU/disk contention with `ingest` WAL fsyncs and `worker` processes. Keeps active tables and partial indexes (`idx_deliveries_due_unlocked`, `idx_events_*_received_id`) hot in memory. |
| **Redis** | Small dedicated node (or managed Redis) on low-latency private networking | Keeps rate limits, route/metadata caches, circuit breaker state, and wake Pub/Sub responsive without competing with PG checkpoints or Node.js GC pauses. |
| **Ingest `WAL_DIR`** | Separate local NVMe volume/disk per `ingest` node | Ensures incoming webhook `202` latency stays flat during heavy PostgreSQL checkpoints or maintenance windows. |
| **Workers / API** | Scale horizontally as CPU or receiver concurrency grows | Stateless (aside from local spool on API fallback); easy to add/remove replicas behind a load balancer. |

**PostgreSQL tuning checklist for high-churn webhook workloads:**
- **Built-in 8 GB VM defaults (`docker-compose.yml`):** `shared_buffers=2GB`, `effective_cache_size=6GB`, `work_mem=16MB`, `maintenance_work_mem=256MB`, `random_page_cost=1.1`, `checkpoint_timeout=15min`, `checkpoint_completion_target=0.9`, `min_wal_size=1GB`, `max_wal_size=4GB`, `wal_buffers=16MB`, `wal_compression=on`, `max_parallel_workers_per_gather=1`, `max_parallel_workers=2`, and `shm_size=256mb` (override via `POSTGRES_*` env vars). `scripts/postgres-as-user.sh` forwards all `command:` flags to PostgreSQL.
- **Avoid checkpoint/WAL feedback loops:** if Postgres logs `checkpoints are occurring too frequently (12 seconds apart)`, every forced checkpoint triggers **full-page writes** on the next write to each page, multiplying WAL volume and causing back-to-back checkpoints. Recreate Postgres with the tuned Compose defaults (`docker compose up -d --force-recreate postgres`), verify with `SHOW shared_buffers; SHOW max_wal_size;`, and increase `POSTGRES_MAX_WAL_SIZE` (up to `8GB`–`16GB` if disk allows) and keep `POSTGRES_WAL_COMPRESSION=on` (or `lz4`/`zstd` if built in).
- **Targeted `deliveries` indexes:**
  - `idx_deliveries_due_unlocked_effective` — `(endpoint_id, COALESCE(next_retry_at, created_at), created_at) WHERE status IN ('pending', 'retrying') AND locked_at IS NULL` (worker claim order)
  - `idx_deliveries_queued_status` — `(status, first_eligible_at, next_retry_at) WHERE status IN ('pending', 'retrying')` (`/api/system/status` queue counts)
  - `idx_deliveries_active_status` — `(endpoint_id, status) WHERE status IN ('pending', 'retrying', 'dead')` (`/api/diagnostics`)
  - `idx_deliveries_created_status` — `(created_at, status)` (index-only scan for unscoped `GET /api/stats`)
  - *Existing large DB rollout:* run `CREATE INDEX CONCURRENTLY IF NOT EXISTS ...` in `psql` for these four indexes before restarting the app containers so startup does not hold write-blocking `SHARE` locks while building them.
- **Read-storm protection:** `/api/system/status`, `/api/stats`, and `/api/diagnostics` use `5s` per-pool single-flight TTL caching and `SET LOCAL statement_timeout` (`DASHBOARD_QUERY_TIMEOUT_MS`, default `15000ms`), and the dashboard guards `loadSharedData()` against overlapping refreshes.
- **Higher-scale sizing:** on dedicated larger DB servers, set `shared_buffers` to ~25% of RAM, `effective_cache_size` to ~75% of RAM, and increase `max_wal_size` (`4GB`–`16GB`) to avoid frequent forced checkpoints.
- **Autovacuum:** tune `autovacuum_vacuum_scale_factor` lower (e.g., `0.02`–`0.05`) on `deliveries` and `delivery_attempts` if churn is high so partial indexes stay compact.
- **Private networking:** keep `ingest`, `worker`, Redis, and PostgreSQL in the same datacenter/VLAN to keep per-query latency sub-millisecond.
- **Incident Recovery Mode:** during severe PostgreSQL contention or outages, click **Recovery Mode** in **Operations → Diagnostics** (or `POST /api/system/recovery` / `HOOKRELAY_RECOVERY_MODE=true`). Non-essential APIs return `503`, `worker`/`cron`/`retention`/`spool` pause, isolated `ingest` stays `200` and buffers strictly to append-only WAL, and the **Recovery Console** lets Site Admins inspect and cancel stuck client read queries before exiting recovery.

---

### 4. Keep tables lean with Data Retention

High-volume webhook systems degrade mostly from bloated tables and indexes over time:

- Configure **Administration → Platform Settings → Data Retention** (or scheduled SQL cleanup jobs in [SQL cron examples](./cron-sql-examples.md)).
- Keep `dead` letter inspection windows bounded if your volume is tens of millions of events per month.
- See [Prometheus metrics](./metrics.md) for ongoing monitoring of WAL depth, spool backlogs, and delivery latency.

---

## Node.js vs. Go/Rust Gateways

Compiled gateways (Go/Rust, such as Convoy, Svix, or Hook0) have lower per-message CPU and memory overhead and avoid JavaScript garbage-collection pauses—which gives them an edge in raw single-node throughput and massive fan-out (e.g., 1 event → 10+ subscribers).

However, for most deployments up through hundreds of sustained events/sec (hundreds of millions of webhooks/month), **architecture and storage dominate language choice**:

- Separating PostgreSQL onto fast dedicated hardware, disabling full `2xx` attempt body logging, raising `Parallel Concurrency`, and scaling `worker` / `ingest` replicas typically yields **much larger gains** than switching languages.
- Note that HookRelay's built-in **JavaScript transform sandbox** (`lodash`, `dayjs`, `router.endpoints`, dynamic URLs) is also a natural fit on Node.js.
- When sustained volume reaches many thousands of events/sec per cluster, consider partitioning traffic across dedicated HookRelay clusters (or evaluating a Go/Rust core alongside your broker layer—see [Event brokers](./event-brokers.md)).
