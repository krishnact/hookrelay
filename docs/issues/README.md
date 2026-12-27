# Follow-up Performance Issues (Phases 2–4)

Phase 1 performance improvements (batched `unnest()` delivery and attempt inserts, batched worker completion updates and rate-limit deferrals, raw-script `vm.Script` cache key + cached library flags, and per-batch VM context checkout) are already implemented on branch `feat/multi-tenant`.

Because `gh` CLI is not currently authenticated in this environment (`gh auth login` has not been run), the remaining roadmap items are stored here as ready-to-file GitHub issue markdown files.

## Issue Index

| # | Phase | File | Suggested Labels | Summary |
|---|-------|------|------------------|---------|
| 1 | Phase 2 | [01-micro-batch-wal-and-spool-drain.md](./01-micro-batch-wal-and-spool-drain.md) | `performance`, `ingestion`, `postgres` | Micro-batch 50–200 WAL/spool records per PostgreSQL transaction with multi-row `INSERT` and single checkpoint/notify |
| 2 | Phase 2 | [02-redis-metadata-and-pool-routing-cache.md](./02-redis-metadata-and-pool-routing-cache.md) | `performance`, `redis`, `routing` | Add Redis + L1 in-memory caches for workspaces, sources, webhook target lookup, common-pool routing, and `loadSourceRoutes()` |
| 3 | Phase 3 | [03-redis-shared-circuit-breaker-and-wake-coalescing.md](./03-redis-shared-circuit-breaker-and-wake-coalescing.md) | `performance`, `redis`, `worker` | Share circuit breaker state across workers in Redis, coalesce wake notifications via Redis Pub/Sub, and cache org memberships |
| 4 | Phase 3 | [04-single-pass-payload-parsing-and-lazy-registry.md](./04-single-pass-payload-parsing-and-lazy-registry.md) | `performance`, `routing`, `transform` | Parse JSON payload once per event and skip `buildEventRegistry()` when routing hooks/scripts do not use it |
| 5 | Phase 3 | [05-worker-claim-scaling-and-redis-ready-queues.md](./05-worker-claim-scaling-and-redis-ready-queues.md) | `performance`, `worker`, `postgres`, `redis` | Add partial covering index for due deliveries, cap window scan size, and evaluate optional Redis ready sets for large backlogs |
| 6 | Phase 4 | [06-configurable-attempt-body-storage.md](./06-configurable-attempt-body-storage.md) | `performance`, `storage`, `settings` | Make `delivery_attempts` full request/response body storage configurable (e.g., full on failure, truncated/omitted on `2xx`) |
| 7 | Phase 4 | [07-events-pagination-and-lateral-last-attempt.md](./07-events-pagination-and-lateral-last-attempt.md) | `performance`, `api`, `postgres` | Replace correlated `SELECT MAX(a.attempted_at)` subquery in `GET /api/events` with `LEFT JOIN LATERAL` or denormalized `last_attempt_at` |

## Filing via GitHub CLI

Once authenticated (`gh auth login`), run from the repository root in PowerShell:

```powershell
gh issue create --title "Perf: Micro-batch WAL and spool drain into PostgreSQL" --label "performance,ingestion,postgres" --body-file docs/issues/01-micro-batch-wal-and-spool-drain.md
gh issue create --title "Perf: Add Redis + L1 caching for workspace, source, and common-pool routing metadata" --label "performance,redis,routing" --body-file docs/issues/02-redis-metadata-and-pool-routing-cache.md
gh issue create --title "Perf: Redis-shared circuit breaker, coalesced wake notifications, and org membership cache" --label "performance,redis,worker" --body-file docs/issues/03-redis-shared-circuit-breaker-and-wake-coalescing.md
gh issue create --title "Perf: Single-pass JSON payload parsing and lazy event registry construction" --label "performance,routing,transform" --body-file docs/issues/04-single-pass-payload-parsing-and-lazy-registry.md
gh issue create --title "Perf: Scale worker claim query with partial covering index and optional Redis ready queues" --label "performance,worker,postgres,redis" --body-file docs/issues/05-worker-claim-scaling-and-redis-ready-queues.md
gh issue create --title "Perf: Configurable delivery_attempts body storage for 2xx responses" --label "performance,storage,settings" --body-file docs/issues/06-configurable-attempt-body-storage.md
gh issue create --title "Perf: Optimize GET /api/events pagination and last_attempt_at lookup" --label "performance,api,postgres" --body-file docs/issues/07-events-pagination-and-lateral-last-attempt.md
```
