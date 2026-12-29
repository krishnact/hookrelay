# Putting hookrelay Behind Caddy

[Docs home](./README.md) · [Architecture](./architecture.md) · [Back to README](../README.md) · [Security](./security.md) · [Dokploy](./deployment-dokploy.md)

Caddy handles automatic HTTPS (Let's Encrypt / ZeroSSL), HTTP/2, SSE streaming, and active/passive load balancing out of the box.

> **Important for SSE (`/api/stream`):** Set `flush_interval -1` on `reverse_proxy` so Caddy does not buffer Server-Sent Events.

---

## Single-Instance Caddyfile

```caddyfile
hooks.example.com {
    # Security headers
    header {
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        Referrer-Policy "strict-origin-when-cross-origin"
        -Server
    }

    # Match Fastify's 10MB body limit
    request_body {
        max_size 10MB
    }

    reverse_proxy 127.0.0.1:9090 {
        flush_interval -1
        health_uri /readyz
        health_interval 5s
        health_timeout 2s
    }
}
```

### Optional: Expose ONLY `/webhook/*` publicly, restrict Dashboard/API to VPN/LAN

```caddyfile
hooks.example.com {
    # Always allow webhook providers
    handle /webhook/* {
        reverse_proxy 127.0.0.1:9090 {
            health_uri /readyz
            health_interval 5s
        }
    }

    # Allow health probes internally / from uptime monitors if desired
    handle /healthz {
        reverse_proxy 127.0.0.1:9090
    }
    handle /readyz {
        reverse_proxy 127.0.0.1:9090
    }

    # Restrict dashboard, /api/*, /metrics to private IPs / Tailscale / office IP
    handle {
        @blocked not remote_ip 127.0.0.1/32 10.0.0.0/8 100.64.0.0/10 192.168.0.0/16
        respond @blocked "Forbidden" 403

        reverse_proxy 127.0.0.1:9090 {
            flush_interval -1
        }
    }
}
```

---

## Routing `/webhook/*` to the Isolated `ingest` Services (Dual Active/Active)

`docker-compose.yml` runs **two** isolated ingest services — `ingest` on port `9092` (`./data/wal:/app/wal`) and `ingest2` on port `9093` (`./data/wal2:/app/wal`) — each with its own dedicated local WAL directory and `/readyz` health check, keeping incoming webhook traffic isolated from heavy dashboard/analytics/backup queries on `hookrelay:9090`:

```caddyfile
hooks.example.com {
    request_body {
        max_size 16MB
    }

    handle /webhook/* {
        reverse_proxy 127.0.0.1:9092 127.0.0.1:9093 {
            health_uri /readyz
            health_interval 5s
            health_timeout 2s
            health_status 200
            fail_duration 15s
            max_fails 2
            lb_policy round_robin
            lb_try_duration 5s
            lb_try_interval 250ms
        }
    }

    handle {
        reverse_proxy 127.0.0.1:9090 {
            flush_interval -1
            health_uri /readyz
            health_interval 5s
            health_timeout 2s
        }
    }
}
```

> Each `ingest` instance must own its own dedicated local `WAL_DIR` — never share a WAL directory across containers or with `SPOOL_DIR`. Set `SHUTDOWN_PRE_STOP_MS=3000` (or `6000`) so Caddy sees `503` on `/readyz` before a shutting-down instance closes its socket.

---

## Multi-Instance Load Balancing Caddyfile

When running multiple `hookrelay` API/ingestion nodes pointing at the **same PostgreSQL 19 and Redis**:

- Each API node keeps its **own local `SPOOL_DIR`** disk volume (do **not** share a spool directory across containers/hosts over NFS).
- Run delivery workers separately (`HOOKRELAY_EMBED_WORKER=false` on API nodes).
- Set `SHUTDOWN_PRE_STOP_MS=3000` so Caddy notices `503` before a shutting-down node closes its socket.

```caddyfile
hooks.example.com {
    reverse_proxy hookrelay-1:9090 hookrelay-2:9090 hookrelay-3:9090 {
        # Active health checks (public, no auth required)
        health_uri /readyz
        health_interval 5s
        health_timeout 2s
        health_status 200

        # Passive health checks & transparent failover
        fail_duration 15s
        max_fails 2
        lb_policy round_robin
        lb_try_duration 5s
        lb_try_interval 250ms

        # Keep SSE (/api/stream) unbuffered
        flush_interval -1
    }
}
```

---

## Near Zero-Downtime Rolling Deploys & Drain Mode

Take any node out of rotation from the Dashboard (**Operations → Diagnostics → Overview → Load Balancer & Traffic Control → Take Down (Drain)**) or via API:

```bash
# 1. Mark node 1 DOWN (immediately returns 503 on /readyz, /api/health, and /webhook/:domain_id/:workspace/:source)
curl -u "$HOOKRELAY_USERNAME:$HOOKRELAY_PASSWORD" \
  -X POST http://hookrelay-1:9090/api/system/drain \
  -H "Content-Type: application/json" \
  -d '{"reason":"rolling upgrade"}'

# 2. Check status until spool pending files and in-flight count reach 0
curl -u "$HOOKRELAY_USERNAME:$HOOKRELAY_PASSWORD" \
  http://hookrelay-1:9090/api/system/status

# 3. Restart / upgrade node 1 (graceful SIGTERM waits for spool & queue drain)
docker compose up -d --no-deps hookrelay

# 4. If bringing the same running instance back without restarting:
curl -u "$HOOKRELAY_USERNAME:$HOOKRELAY_PASSWORD" \
  -X POST http://hookrelay-1:9090/api/system/resume
```

### Graceful Shutdown Sequence (`SIGTERM` / `SIGINT`)

1. Node flips to `shutting_down` → `/readyz` & `/api/health` immediately return `503` (`/healthz` stays `200` so orchestrators don't kill it early).
2. Waits `SHUTDOWN_PRE_STOP_MS` so Caddy stops routing new requests.
3. Stops cron/retention schedulers and closes the HTTP listener (idle keep-alive sockets closed).
4. Drains all pending local **disk spool** files into PostgreSQL.
5. Embedded worker drains in-flight requests + due queued deliveries; standalone worker pods stop claiming new rows, drain in-flight work, and release any remaining locks on timeout so sibling pods pick them up right away (bounded by `SHUTDOWN_DRAIN_TIMEOUT_MS`).
6. `docker-compose.yml` sets `stop_grace_period: 60s` so Docker waits for the drain before sending `SIGKILL`.

---

## Near Zero-Downtime Maintenance (Dual `ingest` & Rolling Updates)

`docker-compose.yml` defines `ingest` (`:9092`, `./data/wal`) and `ingest2` (`:9093`, `./data/wal2`) so webhook ingestion stays available during rolling updates behind Caddy. This is **near zero-downtime** maintenance (rather than strictly zero-downtime) because Caddy health checks poll every `5s` (brief retries are absorbed by `lb_try_duration 5s`), and recreating a single `hookrelay` API/dashboard instance or PostgreSQL still briefly pauses non-ingestion APIs/deliveries while `ingest` buffers webhooks to WAL. Two `ingest` containers must **never** share the same `WAL_DIR`.

### Recommended — Rolling Update Script (`scripts/rolling-update-ingest.sh`)

```bash
chmod +x scripts/rolling-update-ingest.sh   # first time only
./scripts/rolling-update-ingest.sh
```

What the script does:
1. Builds `ingest` and `ingest2` while both remain online (`--no-build` to skip).
2. On first bootstrap (if `ingest2` is not yet running), starts `ingest2` **first**, waits for `:9093/readyz`, and sleeps `--settle` seconds (default `6s`) so Caddy adds it to rotation before touching `ingest`.
3. Checks `ingest` WAL `pending_bytes`, recreates `ingest` (`--no-deps --force-recreate`), waits for `:9092/readyz`, and sleeps `--settle` seconds so Caddy confirms it healthy.
4. Checks `ingest2` WAL `pending_bytes`, recreates `ingest2`, and waits for `:9093/readyz`.

Flags: `--no-build`, `--settle <sec>` (default `6`), `--ready-timeout <sec>` (default `90`), `--drain-timeout <sec>` (default `30`).

### Full Rollout Order (App + Indexes + PostgreSQL Tuning)

1. Create any new `deliveries` indexes `CONCURRENTLY` in `psql` (zero write blocking; see [Performance & Scaling](./performance-and-scaling.md)).
2. Build all images while live (`docker compose build hookrelay ingest ingest2 worker`).
3. Run `./scripts/rolling-update-ingest.sh --no-build` to roll `ingest` and `ingest2` with near zero downtime, then update `hookrelay` and `worker` (`docker compose up -d --no-deps --force-recreate hookrelay worker`).
4. Enable **Recovery Mode** in **Operations → Diagnostics** (or `POST /api/system/recovery {"enabled":true}`) — both `ingest` and `ingest2` keep returning `202` into their append-only WALs while `worker`, cron, retention, and spool drain pause cleanly.
5. Recreate PostgreSQL (`docker compose up -d --force-recreate postgres`) — keep Redis running so it retains the recovery flag — and verify with `SHOW shared_buffers; SHOW max_wal_size;`.
6. Exit **Recovery Mode** from the Recovery Console so `ingest` and `ingest2` drain buffered WAL and workers resume.
