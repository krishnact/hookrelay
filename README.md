# hookrelay

**A self-hosted webhook gateway for receiving, routing, transforming, and delivering events to your applications.**

hookrelay sits between webhook providers and your services. It accepts incoming events, stores them safely, applies your routing and transform rules, and delivers them with retries, rate limits, and a live dashboard.

[![CI](https://github.com/krishnact/hookrelay/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/krishnact/hookrelay/actions/workflows/ci.yml)
[![Node.js 26+](https://img.shields.io/badge/Node.js-26%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Features](#features) · [Where it stands out](#where-hookrelay-stands-out) · [Quick Start](#quick-start) · [Documentation](#documentation) · [Technical Guide](./docs/architecture.md)

---

## What you can do with hookrelay

- Accept webhooks from Stripe, GitHub, Twilio, Shopify, or any generic HTTP sender, including GET postbacks
- Route one source to many destinations, or many sources to one destination
- Let a router script choose which endpoints receive each event
- Filter and reshape payloads before they leave the gateway
- Deliver with GET or POST, and keep the original query string
- Retry failed deliveries and inspect every attempt in the dashboard
- Optionally publish each endpoint’s final HTTP response to a Kafka topic
- Protect sources with signatures and named access tokens
- Operate the gateway from a web UI, API, or scheduled jobs

```mermaid
flowchart LR
  Providers["Webhook providers"] -->|"incoming webhooks"| Gateway["hookrelay"]
  Gateway -->|"routed deliveries"| Apps["Your applications"]
  Operators["Operators"] -->|"manage and inspect"| Dashboard["Dashboard"]
  Dashboard -->|"configure and monitor"| Gateway
```

---

## Features

### Reliable intake
Incoming webhooks are accepted only after they are stored durably. If the database is briefly unavailable, events wait on disk and are processed when the system recovers.

### Flexible routing
Sources receive events. Routers decide which endpoints should get them. One workspace can fan out, join, or map many sources to many destinations. A router transform can include or exclude destinations for a single event, so a sale can go to an audit service and a buyer while test traffic stays on the audit path.

### Transforms and filters
Router and endpoint scripts can drop events, rewrite payloads, delay delivery, cap retries, or deduplicate. If a transform fails, you can park the event or pass it through unchanged, then reprocess it after the script is fixed.

### Delivery control
Each destination can have its own timeout, retry policy, rate limit, batch size, in-flight cap, and FIFO, LIFO, or random queue order. Slow receivers are isolated so they do not stall healthy ones. Failed deliveries retry automatically and can be replayed from the dashboard.

### Visibility
The dashboard shows the event log, a per-event timeline, input and transform details, delivery attempts, analytics, and diagnostics. Live updates can be paused while you inspect a problem.

### Access and safety
HookRelay is **multi-organization**: each organization owns a unique 4-letter lowercase `domain_id` (with `pool` reserved for shared common pool sources) and house-cleaning workspaces inside it. Sources use the uniform URL `/webhook/:domain_id/:workspace/:source` (and `/webhook/pool/default/:source` for common pool routing). Sources can require provider signatures and named tokens. The dashboard supports local users, email-based usernames, roles (`super_admin`/`admin`/`support` in Site Admin; `admin`/`operator` in standard orgs), invitations (SMTP + copyable one-time links), impersonation, SSO/OIDC, and artifact locking. Critical sources, routers, and endpoints can be locked to prevent accidental edits.

### Operations
Export and import configuration, back up the gateway, run HTTP, webhook, or SQL cron jobs, and drain traffic for maintenance. SQL cron jobs can delete only from the events table, so cleanup rules can keep failed events for investigation.

### Scale-out
Run a single node for a small install, or split ingest, dashboard, and delivery workers across machines. Each ingest node keeps its own write-ahead log. Extra workers claim from the shared PostgreSQL queue.

---

## Screenshots

### Events Dashboard
Real-time event log with per-minute volume chart, organization context, customizable payload columns (such as `PRICE`), and resizable sticky columns.

![Events dashboard showing 29,621 webhooks in the last 15 minutes, 100% delivery rate, per-minute peak chart, and custom PRICE column](./docs/images/events-dashboard.png)

### Platform Settings (Retry & Backoff)
Site Admin global controls for retry backoff (with live schedule preview), worker concurrency, limits, Kafka reply, data retention, transform sandbox, SMTP, and SSO/OIDC.

![Platform Settings Retry and Exponential Backoff with live Schedule Preview](./docs/images/platform-settings-retry.jpg)

### Settings → About (Site Admin View)
Version, Git commit hash, build metadata, Node.js runtime, PostgreSQL connection latency, and rate limiter backend. *(Regular organization members see a streamlined version/organization/source card.)*

![Settings About page in Site Admin view showing version, commit, build time, Node.js runtime, PostgreSQL latency, and Redis rate limiter](./docs/images/settings-about-admin.jpg)

---

## Where hookrelay stands out

These are the operating controls that matter most when one source feeds receivers with different latency, method, and freshness needs. A fuller comparison with other self-hosted gateways is in [HookRelay Comparison](./docs/HookRelay-Comparison.md).

| Strength | What you get |
|---|---|
| **GET and POST in both directions** | Named sources can accept GET or POST and keep the original query string. Each destination can send GET or POST, including a bodyless GET to a tracking URL. |
| **Router chooses destinations per event** | One router script can return `include_endpoints` or `exclude_endpoints` for that event, using endpoint ID, name, or URL — including load balancing across `router.endpoints`. |
| **Dynamic endpoints (per-event target URLs)** | Mark an endpoint as **Dynamic** (`dynamic: true`) so a router or endpoint transform can override its destination URL per event via `decisions.endpoint_urls` (authenticated events only). See [`examples/transforms`](./examples/transforms/README.md). |
| **Per-endpoint concurrency and queue order** | Each destination can set its own in-flight limit and drain as FIFO, LIFO, or random. A slow partner can stay at a few concurrent requests while a faster internal service uses more slots. |
| **Durable intake before the database** | An event is acknowledged only after it is stored on disk. If PostgreSQL is briefly unavailable, the local spool or WAL keeps the payload until drain succeeds. |
| **Independent ingest and delivery scale** | Add ingest nodes behind a load balancer, each with its own WAL directory, and add remote workers when receivers are slow. Redis shares routing state and rate counters. |
| **Scheduled cleanup and callbacks** | Administrators can schedule restricted SQL cleanup plus HTTP or webhook jobs in the same application, with UTC schedules and PostgreSQL claim locks across API replicas. |
| **Transform failure recovery** | Park events when a script throws, fix the script, and reprocess them without asking the sender to resubmit. |
| **Kafka reply publishing** | After the final HTTP attempt, publish the destination response to a per-endpoint Kafka topic so a front-end app can wait, correlate by `event_id`, and answer its caller. |
| **Near zero-downtime maintenance & Recovery Mode** | Run dual active/active WAL-backed `ingest` nodes (`:9092` / `:9093`) behind Caddy with a built-in rolling update script (`scripts/rolling-update-ingest.sh`). During PostgreSQL incidents or upgrades, flip **Recovery Mode** from the UI (propagated via Redis, no DB required): non-essential APIs/workers pause while `ingest` keeps returning `202` into append-only WAL, and Site Admins can inspect and cancel stuck read queries from the Recovery Console. See [Caddy & Maintenance Guide](./docs/deployment-caddy.md). |

Worked scenarios for these controls, including the App X synchronous POST flow, are in [Use cases](./docs/use-cases.md).

---

## Observed Performance

As a rough baseline from a single-node **UpCloud VPS (4 vCPU, 8 GB RAM)** running the full stack:

| Workload | Throughput | Notes |
|---|---|---|
| **Ingestion** | ~300 events/sec | Accepting and durably persisting incoming webhooks |
| **Queue drain (delivery)** | ~150 events/sec | Load balancing across two endpoints, no payload transformation |

![15-minute load test on UpCloud 4 vCPU / 8 GB RAM VPS: 119,486 webhooks, 100% delivery rate, 0 dead letters](./docs/images/benchmark-4vcpu-8gb.png)

Actual numbers vary with payload size, receiver latency, TLS overhead, database disk IOPS, transform scripts, and the number of ingest/worker replicas. See [`examples/stressTest`](./examples/stressTest/README.md) to benchmark your own deployment and [Performance & scaling](./docs/performance-and-scaling.md) for tuning and dedicated PostgreSQL/Redis hardware guidance.

---

## Quick Start

### 1. Start with Docker Compose (recommended)

```bash
git clone https://github.com/krishnact/hookrelay.git
cd hookrelay

# Create .env and local data folders
sh scripts/init-env.sh           # Linux / macOS
# .\scripts\init-env.ps1         # Windows (PowerShell)

# Optional: uncomment in .env to auto-create sample orgs, users, sources, routers & endpoints:
#   HOOKRELAY_SEED_SAMPLE_ORGS=true
#   HOOKRELAY_SAMPLE_PASSWORD=ChangeMe123!

docker compose up -d
```

Open `http://127.0.0.1:9090` and sign in with `HOOKRELAY_USERNAME` and `HOOKRELAY_PASSWORD` from `.env`.

### 2. Create a Site Admin and an Organization

If you want to create your own Site Admin user or Organization interactively (no sample data needed):

```bash
# Create or reset a user in the Site Admin organization (super_admin | admin | support)
docker compose exec hookrelay node scripts/set-site-admin.mjs

# Create a new Organization (random 4-letter domain_id) + its Admin user
docker compose exec hookrelay node scripts/create-org-admin.mjs
```

Both scripts prompt interactively for any omitted options (email is used as the username by default). See [Multi-organization & common pool](./docs/multi-organization.md) for non-interactive flags.

### 3. Try the seeded sample organizations (optional)

When `HOOKRELAY_SEED_SAMPLE_ORGS=true` is set (disable in production), startup idempotently seeds:

| Organization | `domain_id` | Sample users (password: `HOOKRELAY_SAMPLE_PASSWORD` or `ChangeMe123!`) | Sample sources / endpoints |
|---|---|---|---|
| **Site Admin** | `pool` | `siteadmin` (`admin`), `support` (`support`) | Common pool source `orders-pool` |
| **Acme Corp** | `acme` | `acme_admin` (`admin`), `acme_op` (`operator`) | Source `stripe`, workspaces `default` & `billing`, endpoints `acme-orders` & `acme-billing` |
| **Beta Labs** | `beta` | `beta_admin` (`admin`) | Source `stripe`, endpoint `beta-orders` |

Send a signed test event through the common pool to watch it fan out to both `acme-orders` and `acme-billing`:

```bash
BODY='{"event_type":"order.created","order_id":"ord_1001","total":42}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "whsec_sample_orders_pool" | awk '{print $2}')

curl -X POST "http://127.0.0.1:9092/webhook/pool/default/orders-pool?domain_id=acme" \
  -H "Content-Type: application/json" \
  -H "x-webhook-signature: $SIG" \
  -d "$BODY"
```

Or run a counted load-test pass after the stack is up:

```bash
bash examples/exampleTest/run-docker.sh --prepare --set set-basic --duration 20 --rate 2
```

### Standalone Node.js

Requires Node.js 26+, PostgreSQL 19, and Redis 7.

```bash
npm ci && npm run build:server
npm --prefix dashboard ci && npm --prefix dashboard run build

export DATABASE_URL="postgres://hookrelay:your-password@127.0.0.1:5432/hookrelay"
export REDIS_URL="redis://127.0.0.1:6379"
export HOOKRELAY_SEED_SAMPLE_ORGS=true   # optional: seed sample orgs, users & endpoints

node dist/index.js init
node dist/index.js start

# Or run the interactive helpers directly:
npm run site-admin:set
npm run org:create-admin
npm run seed:sample
```

---

## Documentation

| Guide | What's inside |
|---|---|
| [Documentation home](./docs/README.md) | Index of every guide |
| [Technical architecture](./docs/architecture.md) | Components, main source files, event lifecycle, delivery states, and limitations |
| [Multi-organization & common pool](./docs/multi-organization.md) | Organizations, workspaces, roles, impersonation, invitations, SMTP, VM pools, common pool routing, and uniform `/webhook/:domain_id/:workspace/:source` URLs |
| [Configuration & backups](./docs/configuration.md) | Environment variables, live limits, optional YAML, backup and restore |
| [Security guide](./docs/security.md) | Dashboard auth, source tokens, signing secrets, network hardening |
| [Users, roles & SSO](./docs/auth-and-sso.md) | Local users, roles, and OpenID Connect setup |
| [Caddy deployment](./docs/deployment-caddy.md) | HTTPS, health checks, and load balancing |
| [Dokploy deployment](./docs/deployment-dokploy.md) | Compose and managed database setups |
| [Remote workers](./docs/remote-workers.md) | Extra delivery workers on other machines |
| [Event brokers](./docs/event-brokers.md) | Kafka, RabbitMQ, similar bridges, and Kafka reply publishing |
| [API reference](./docs/api-reference.md) | Ingestion, events, routing, auth, and metrics |
| [SQL cron examples](./docs/cron-sql-examples.md) | Scheduled endpoint, cleanup, and abort jobs |
| [Cron, retries & troubleshooting](./docs/cron-and-troubleshooting.md) | Retry timing, circuit breaker, and common fixes |
| [Prometheus metrics](./docs/metrics.md) | Scrape key, metric catalog, and alert rules |
| [Performance & scaling](./docs/performance-and-scaling.md) | Benchmarks, tuning levers, dedicated PostgreSQL/Redis hardware, and scaling guidance |
| [HookRelay comparison](./docs/HookRelay-Comparison.md) | Where hookrelay stands out against other self-hosted gateways |
| [Use cases](./docs/use-cases.md) | App X synchronous POST and other distinguishing workflows |

---

## Examples

- [Transform script templates](./examples/transforms/README.md) loaded directly into the Dashboard Transform Editor (filtering, load balancing, dynamic endpoints)
- [Importable example sets](./examples/import/README.md) for fan-out, join, transform, and delivery patterns
- [Docker tester](./examples/exampleTest/run-docker.sh) that imports a set, sends payloads, and reports counts
- [Stress test](./examples/stressTest/README.md) for load and latency checks

---

## Development

```bash
npm install
npm --prefix dashboard install
npm run dev
npm --prefix dashboard run dev
npm test
```

---

## Origin and license

hookrelay started as a fork of [`me-npm/hookdash`](https://github.com/me-npm/hookdash). Thank you to the original authors.

Contributions are welcome. Licensed under [MIT](LICENSE).
