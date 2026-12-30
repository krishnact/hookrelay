# API Reference

[Docs home](./README.md) · [Architecture](./architecture.md) · [Back to README](../README.md) · [Security](./security.md) · [SQL Cron Examples](./cron-sql-examples.md) · [Cron & Troubleshooting](./cron-and-troubleshooting.md)

All `/api/*` routes require HTTP Basic Auth when `HOOKRELAY_USERNAME` & `HOOKRELAY_PASSWORD` are set (except `GET /api/health`).

---

## Webhook Ingestion

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` / `GET` | `/webhook/:domain_id/:workspace/:source` | Token (if linked) + Signature | Durably spool incoming webhook (`202 Accepted`, `401` if invalid/missing linked auth token, `404` if org/workspace not found, `409` if forwarding loop headers detected unless `ALLOW_WEBHOOK_LOOPS=true`, or `503` with `Retry-After: 5` when draining). Matches `:domain_id` or org `slug` (case-insensitive). |
| `POST` / `GET` | `/webhook/pool/default/:source` | Token (if linked) + Signature | Common pool ingestion (`org_site_admin` uses reserved `domain_id = 'pool'`). Verified once, then routed by `(pool_source, domain_id, event_type)` to all matching active endpoints of the target organization. |

Accepted token headers: `Authorization: Bearer <token>`, `X-API-Key: <token>`, or `X-HookRelay-Token: <token>`. Legacy 1- and 2-segment webhook routes have been removed.

---

## Health, Readiness & Traffic Control

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/healthz` | Public | Liveness probe (always `200` while process is alive) |
| `GET` | `/readyz` | Public | Readiness probe for Caddy / K8s (`200` when `up` + PostgreSQL healthy + Redis connected, `503` otherwise) |
| `GET` | `/api/health` | Public | Detailed readiness check including `checks.postgres`, `checks.redis`, `checks.spool`, and `rate_limiter` (`200` or `503`) |
| `GET` | `/api/system/status` | Session/Basic | System mode (`up` / `draining` / `recovery` / `shutting_down`), dependency checks, spool & queue counts including `queue.oldest_queued_at`, `queue.oldest_queued_age_ms`, and `queue.snapshot_at` (SWR-cached `30s` fresh / `5m` stale; always `200`; skips DB queue counts in `recovery` mode) |
| `POST` | `/api/system/drain` | Admin | Mark instance down (`{ "reason": "maintenance" }`); health & ingestion immediately return `503` |
| `POST` | `/api/system/resume` | Admin | Resume accepting traffic (`409` if shutting down or if `HOOKRELAY_RECOVERY_MODE=true`) |
| `POST` | `/api/system/recovery` | Site Admin | Enable/disable global Recovery Mode (`{ "enabled": true, "reason": "..." }`); broadcasts via Redis so `ingest` switches to append-only WAL, `worker` pauses queue claims, and non-essential APIs return `503` |
| `GET` | `/api/system/recovery/pg-activity` | Site Admin | Read-only `pg_stat_activity` snapshot for active/in-transaction client backends (`4s` `statement_timeout`) |
| `POST` | `/api/system/recovery/pg-cancel` | Site Admin | Signal active client backends (`{ "pid": 123 }` or `{ "cancel_all_reads": true }`); uses `pg_cancel_backend` by default, or `pg_terminate_backend` only with `{ "force_terminate": true }`. `cancel_all_reads` matches only `SELECT`/`WITH` and excludes writes |
| `POST` | `/api/system/spool/clear-rejected` | Admin | Move rejected spool files into `spool/recycle-bin` in a bounded non-blocking batch (up to 5,000 per call; preserves payloads) |
| `POST` | `/api/system/spool/empty-recycle-bin` | Admin | Permanently delete files from `spool/recycle-bin` (requires `{ "confirm": true }`, up to 5,000 per call) |

During **Recovery Mode**, `hookrelay` returns `503` (`mode: "recovery"`, `Retry-After: 5`) for all `/api/*` and main-server `/webhook/*` routes except `/healthz`, `/readyz`, `/api/health`, `/api/auth/{me,login,logout}`, `/api/system/status`, `/api/system/recovery*`, `/api/system/drain`, `/api/system/resume`, and `/api/system/spool/*`. Dedicated `ingest` keeps accepting webhooks (`202`) into its append-only WAL and keeps `/readyz` returning `200` (with `recovery_mode: true`, `drainer_active: false`) unless disk hits critical reserve or recovery halts.

---

## Auth, Local Users, OIDC SSO & Live Runtime Limits

See [Users, Roles & SSO / OIDC](./auth-and-sso.md) for the full RBAC matrix and Zitadel setup guide.

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/api/auth/me` | Public | Current session state (`auth_enabled`, `authenticated`, `user`) |
| `POST` | `/api/auth/login` | Public | Authenticate env admin or local DB user (`hr_session` cookie) |
| `POST` | `/api/auth/logout` | Public | Revoke DB session and clear `hr_session` cookie |
| `POST` | `/api/auth/change-password` | Local DB User | Change own password and revoke all other active sessions. SSO accounts are rejected. |
| `GET` | `/api/auth/domain-profiles` | Authenticated | Return only the active organization's domain profile (`display_name`, `domain_id`) |
| `POST` | `/api/auth/switch-organization` | Authenticated | Switch the session's active organization (`{ organization_id }`) |
| `GET` | `/api/auth/oidc/providers` | Public | Enabled SSO provider buttons (`id`, `slug`, `name`, `provider_type`) |
| `GET` | `/api/auth/oidc/:slug/start` | Public | Start OIDC Authorization Code + PKCE (`S256`) flow |
| `GET` | `/api/auth/oidc/:slug/callback` | Public | Validate `state`/`nonce`/PKCE, link/provision user (email used as username by default), set `hr_session` cookie |
| `GET` / `POST` | `/api/users` | Env Admin / Site Admin `super_admin` | List or create local DB users in `org_default` (`role`: `operator` \| `admin`; email usernames allowed, 3–200 chars) |
| `PUT` / `DELETE` | `/api/users/:id` | Env Admin / Site Admin `super_admin` | Update role/active status (disabling revokes sessions) or delete user |
| `POST` | `/api/users/:id/reset-password` | Env Admin / Site Admin `super_admin` | Reset user password and revoke all active sessions |
| `GET` / `POST` | `/api/oidc-providers` | Site Admin (`support` read-only) | List or create OIDC/SSO providers (never returns `client_secret`) |
| `PUT` / `DELETE` | `/api/oidc-providers/:id` | Site Admin (`admin` / `super_admin`) | Update or delete an OIDC/SSO provider |
| `POST` | `/api/oidc-providers/:id/test` | Site Admin (`admin` / `super_admin`) | Run live OIDC Discovery check against `issuer_url` |
| `GET` / `POST` | `/api/admin/organizations` | Site Admin (`support` read-only) | List or create organizations (auto-generates 4-letter lowercase `domain_id`; `pool` is reserved) |
| `PUT` / `DELETE` | `/api/admin/organizations/:id` | Site Admin (`super_admin` to delete) | Edit org name, `domain_id`, `transform_mode`, suspend/activate, or delete non-default org |
| `POST` / `DELETE` | `/api/admin/impersonation` | Site Admin (`super_admin` / `admin` / `support`) | Start or exit server-side impersonation of a standard org as `admin` or `operator` |
| `GET` / `POST` | `/api/admin/pool-sources` | Site Admin (`support` read-only) | List or create common pool sources (`/webhook/pool/default/:source`) |
| `GET` | `/api/admin/pool-events` | Site Admin | Inspect raw common pool events and `pool_routing_status` (`routed` / `unrouted`) |
| `GET` | `/api/admin/audit-logs` | Site Admin | View global cross-organization audit log |
| `GET` / `PUT` / `POST` | `/api/admin/smtp`, `/api/admin/smtp/test` | Site Admin (`support` read-only) | Configure or test optional SMTP email for invitations |
| `GET` / `PUT` | `/api/admin/transform-settings` | Site Admin (`support` read-only) | Configure global `TRANSFORM_SANDBOX_MODE` and VM pool settings; returns live pool stats |
| `GET` / `PUT` | `/api/organizations/:orgId` | Org Member / Org Admin | View org details or rename org (`domain_id` is Site Admin only) |
| `GET` / `PUT` / `DELETE` | `/api/organizations/:orgId/members[/:userId]` | Org Member / Org Admin | List members, update role, or remove member |
| `GET` / `POST` | `/api/organizations/:orgId/invitations` | Org Admin | List or create invitations (always returns one-time copyable `/invite/:token` link) |
| `POST` | `/api/organizations/:orgId/invitations/:id/{resend,revoke}` | Org Admin | Rotate token & resend email, or revoke a pending invitation |
| `GET` / `POST` / `DELETE` | `/api/organizations/:orgId/pool-subscriptions[/:subId]` | Org Member / Org Admin | Subscribe org endpoints/routers to a common pool source + `event_type` |
| `GET` | `/api/organizations/:orgId/audit-logs` | Org Admin / Site Admin | View org audit log (impersonation entries gated by `HOOKRELAY_AUDIT_SHOW_IMPERSONATION_TO_ORGS`) |
| `GET` / `POST` | `/api/invitations/:token`, `.../accept` | Public | Preview invitation or accept (signed-in user or new account signup; email defaults as username) |
| `GET` / `PUT` / `DELETE` | `/api/settings/limits` | View (GET) / Admin | Read, live-override in PostgreSQL, or reset runtime limits to ENV defaults |
| `GET` / `PUT` / `DELETE` | `/api/settings/kafka-reply` | View (GET) / Admin | Read, live-override, or reset Kafka reply connection settings. GET never returns the SASL password. |
| `POST` | `/api/settings/kafka-reply/test` | Admin | Test the Kafka reply connection with the current form values |
| `GET` / `POST` / `DELETE` | `/api/settings/saved-filters` | Any User | Manage current user's private saved Event Log filters |

---

## Events & Bulk Actions

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/events` | Paginated event list with filters (see below). **Site Admin & Environment Admin see all events across all organizations and workspaces** (with optional `organization_id` / `workspace_id` filters); standard org users see only their active organization/workspace. |
| `GET` | `/api/events/:id` | Event detail + deliveries. Each delivery includes `attempt_history` with the request/response method, URL, headers, and payload for every HTTP attempt |
| `POST` | `/api/events/:id/replay` | Replay immediately to active matching endpoints. Does not re-apply `initial_delay_ms` (`operator` + `admin`) |
| `DELETE` | `/api/events/:id` | Permanently delete an event (`admin` only; cascades to deliveries) |
| `POST` | `/api/events/bulk/cancel` | Stop processing (`mode`: `mark_dead` \| `delete_deliveries` \| `delete_events`) for `ids` or `all_matching: true` + `filters` (`operator` + `admin`) |
| `POST` | `/api/events/bulk/retry` | Immediately retry (clears `next_retry_at` and `first_eligible_at`, then wakes workers) for `ids` or `all_matching: true` + `filters` (`operator` + `admin`) |
| `POST` | `/api/events/:id/reprocess-transform-failed` | Reprocess Transform Failed deliveries for one event and keep original timestamps |
| `POST` | `/api/events/bulk/reprocess-transform-failed` | Reprocess Transform Failed deliveries for `ids`, `all_matching` + `filters`, or the whole workspace when the body is empty |

### Event Filter Parameters (`GET /api/events` and `filters` in bulk endpoints)

| Param | Type | Description |
|---|---|---|
| `page` / `per_page` | number | Pagination (`per_page` default `20`, max `100`) |
| `source` | string / array | One or more source names (comma-separated in query string or array in bulk body) |
| `endpoint_id` | string / array | One or more endpoint IDs (combined with `status` inside the same delivery `EXISTS` check) |
| `status` | string / array | One or more of: `success`, `pending`, `retrying`, `failed`, `dead`, `transform_failed` |
| `event_type` | string | Exact event type |
| `from` / `to` | ISO timestamp | Filter by `received_at` range (`TIMESTAMPTZ`) |
| `search` | string | Case-insensitive match across `body`, `event_type`, and `id` |
| `payload_path` / `payload_op` / `payload_value` | string | Single JSONB payload field filter (uses PostgreSQL `pg_input_is_valid`) |
| `payload_filter` | JSON array | Multiple AND rules: `[{"path":"data.object.currency","op":"eq","value":"usd"},{"path":"data.object.amount","op":"gte","value":"1000"}]` |

Supported payload field operators (`op`): `eq`, `neq`, `contains`, `exists`, `not_exists`, `gt`, `gte`, `lt`, `lte`. Supports dot notation and numeric array indices (optional `$.` prefix).

---

## Sources

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/sources` | List sources (includes `endpoint_count`, `event_count`, `auth_token_count`, `has_signing_secret`, and lock state) |
| `GET` | `/api/sources/:id` | Get source detail |
| `POST` | `/api/sources` | Create source (`operator` + `admin`) |
| `PUT` | `/api/sources/:id` | Update source (`operator` + `admin`; returns `423 Locked` if locked, even for admins) |
| `DELETE` | `/api/sources/:id` | Delete source (`operator` + `admin`; `409` if events exist, `423` if locked) |
| `POST` | `/api/sources/:id/lock` | Lock source so nobody can edit/delete it (`admin` only) |
| `POST` | `/api/sources/:id/unlock` | Temporarily unlock (`{ duration_hours?: 4 }`, `0.25–168`, or `{ permanent: true }`; `admin` only) |
| `GET` | `/api/sources/export` | Download `hookrelay-sources-YYYY-MM-DD.json` (`?include_secrets=true` optional; `admin` only) |
| `POST` | `/api/sources/import` | Idempotently upsert unlocked sources by `name` (skips locked; `admin` only) |

---

## Routers

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/routers` | List routers with `source_ids`, `endpoint_ids`, `is_default`, and lock state |
| `GET` | `/api/routers/:id` | Get router detail |
| `POST` | `/api/routers` | Create router (`admin` only). Body: `{ name, notes?, event_filter?, transform_script?, transform_failure_policy?, source_ids?, endpoint_ids?, active? }` |
| `POST` | `/api/routers/:id/reprocess-transform-failed` | Re-run the current router transform for deliveries parked as Transform Failed. Original `received_at`, `created_at`, and `first_eligible_at` are kept |
| `PUT` | `/api/routers/:id` | Update router (`admin` only; returns `423 Locked` if locked). The default router can be edited but not deleted |
| `DELETE` | `/api/routers/:id` | Delete router (`admin` only; `409` for the default router, `423` if locked) |
| `POST` | `/api/routers/:id/lock` | Lock router so nobody can edit/delete it (`admin` only) |
| `POST` | `/api/routers/:id/unlock` | Temporarily unlock (`{ duration_hours?: 4 }`, `0.25–168`, or `{ permanent: true }`; `admin` only) |
| `GET` | `/api/routers/export` | Download `hookrelay-routers-YYYY-MM-DD.json` (`admin` only). Includes every exported router plus the sources and endpoints connected to those routers |
| `GET` | `/api/routers/:id/export` | Download one router with its connected sources and endpoints (`admin` only) |
| `POST` | `/api/routers/import` | Idempotently upsert unlocked routers by `name` (skips locked; `admin` only). If the file includes `sources` and `endpoints`, those are created first, then router membership is applied. Import fails with `409` if any source path or endpoint destination already exists or is duplicated in the file. See [`examples/import`](../examples/import/README.md) for complete sets |
| `POST` | `/api/routers/transform/preview` | Run a router transform script and return `{ payload, headers, decisions }` (`admin` only) |

A workspace always has a default router named `default`. New sources and endpoints join it automatically. One delivery is created per matching `(event, router, endpoint)`. Router transform runs once per matched router at ingest, before deliveries are created. Endpoint transforms run later and only reshape payload/headers or drop that delivery. Transform and header context include `router.id`, `router.name`, and `router.endpoints`.

### Router transform return shape

Return `{ payload, headers?, query?, query_string?, decisions? }`. `payload` is the body forwarded to endpoint transforms. `query` / `query_string` replace the forwarded query string. `decisions` may include:

| Field | Effect |
|---|---|
| `drop` / `reason` | Skip every endpoint on this router. Creates dead deliveries so Event Detail still shows the skip. |
| `include_endpoints` | Deliver only to matching endpoint id, name, or URL. |
| `exclude_endpoints` | Skip matching endpoint id, name, or URL. Applied after include. |
| `delay_ms` | Extra wait after the endpoint `initial_delay_ms` (`0–86400000`). |
| `defer_until` | ISO timestamp. Delivery waits until the later of delay and this time. |
| `max_retries` | Per-delivery retry cap (`0–50`). `0` means no retries. |
| `dedupe_key` | First event with this key on the router is delivered. Later events in the window become dead deliveries. Default window is 24h; `dedupe_window_ms` may be `1000–604800000`. |

Replay and bulk retry deliver immediately and skip `delay_ms`, `defer_until`, and `dedupe_key`. They still apply `drop` and include/exclude.

### Transform failure policy

Each router and endpoint has `transform_failure_policy`:

| Value | Effect |
|---|---|
| `park` (default) | Park the delivery as `transform_failed`. The worker does not claim it. |
| `passthrough` | Continue as if that transform was not configured, using the payload and headers from before the failed script. |

After the transform script is fixed, use **Reprocess Transform Failed** (or `POST /api/events/:id/reprocess-transform-failed`, `/api/events/bulk/reprocess-transform-failed`, `/api/routers/:id/reprocess-transform-failed`, `/api/endpoints/:id/reprocess-transform-failed`). Reprocess re-runs the current script and keeps the original event receipt time, delivery `created_at`, and `first_eligible_at`.

### Future transform decisions

These are not implemented yet: `hold`, `skip_batch`, `priority`, `batch_key`, `rate_limit_key`, `timeout_ms`, `tags` / `note`, `split`, and `dead_letter_endpoint`. Destination URL rewrite is out of scope.

---

## Auth Tokens (Many-to-Many with Sources)

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/auth-tokens` | List all named tokens with prefix, expiry, `last_used_at`, and linked `sources: [{ id, name }]` (never returns secrets or hashes) |
| `POST` | `/api/auth-tokens` | Create named token (`{ name, token?, source_ids?, expires_at?, active? }`) — returns plaintext `token` **once** |
| `PUT` | `/api/auth-tokens/:id` | Update `name`, `active`, `expires_at`, and/or `source_ids` |
| `POST` | `/api/auth-tokens/:id/rotate` | Rotate secret while preserving linked sources — returns plaintext `token` **once** |
| `DELETE` | `/api/auth-tokens/:id` | Delete token and unlink from all sources |

---

## Endpoints, Transforms & Playground

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/endpoints` | List endpoints (includes lock state) |
| `POST` | `/api/endpoints` | Create endpoint (`operator` + `admin`) |
| `PUT` | `/api/endpoints/:id` | Update endpoint (`operator` + `admin`; omitted fields preserved; returns `423 Locked` if locked) |
| `DELETE` | `/api/endpoints/:id` | Delete endpoint (`operator` + `admin`; returns `423 Locked` if locked) |
| `POST` | `/api/endpoints/:id/lock` | Lock endpoint so nobody can edit/delete it (`admin` only) |
| `POST` | `/api/endpoints/:id/unlock` | Temporarily unlock (`{ duration_hours?: 4 }`, `0.25–168`, or `{ permanent: true }`; `admin` only) |
| `GET` | `/api/endpoints/export` | Download `hookrelay-endpoints-YYYY-MM-DD.json` (`admin` only). Endpoints are identified by URL |
| `POST` | `/api/endpoints/import` | Idempotently upsert unlocked endpoints by `(workspace_id, url)` (skips locked; `admin` only). New endpoints join the default router |
| `POST` | `/api/endpoints/:id/test` | Send test ping (returns response body + copyable `curl` on failure; `operator` + `admin`) |
| `POST` | `/api/endpoints/:id/reprocess-transform-failed` | Reprocess Transform Failed deliveries for this endpoint and keep original timestamps |
| `POST` | `/api/endpoints/transform/preview` | Preview a JS transform/filter (`operator` + `admin`) |
| `POST` | `/api/playground/send` | Send auto-signed test webhook through live ingestion (`admin` only) |

### Optional Endpoint Fields

| Field | Type | Constraints |
|---|---|---|
| `rate_limit_count` | `number \| null` | `1–100000` (paired with `rate_limit_window_sec`) |
| `rate_limit_window_sec` | `number \| null` | `1–86400` seconds |
| `max_in_flight` | `number \| null` | `1–500` concurrent requests per receiver (`null` = global `default_max_in_flight`) |
| `timeout_ms` | `number` | `1000–120000` total HTTP timeout. Aborts the request if it has not finished in this time. |
| `connect_timeout_ms` | `number` | `100–120000` TCP/TLS handshake timeout. Must be less than or equal to `timeout_ms`. Omitted values default to `min(10000, timeout_ms)`. |
| `allow_insecure_tls` | `boolean` | When `true`, this endpoint accepts self-signed certificates. Default `false` (verify TLS). |
| `initial_delay_ms` | `number` | `0–86400000` ms after webhook receipt before the first delivery (`0` = immediate). Stored on the delivery as `first_eligible_at`. Later edits apply only to newly ingested events. Replay and bulk retry bypass it. |
| `drain_policy` | `'fifo' \| 'lifo' \| 'random'` | Per-endpoint queue ordering when draining (`'fifo'` default, fair round-robin across endpoints) |
| `batch_size` | `number \| null` | `2–500` events per POST (paired with `batch_window_ms`) |
| `batch_window_ms` | `number \| null` | `100–300000` ms max flush wait |
| `transform_script` | `string \| null` | Sandboxed JS body (50ms VM timeout) |
| `transform_failure_policy` | `'park' \| 'passthrough'` | What to do when the transform throws. Default `park`. |
| `kafka_reply_topic` | `string \| null` | Optional Kafka topic for the final destination response. Publishing happens only when Kafka reply is enabled in Settings or by `HOOKRELAY_KAFKA_BROKERS`. Topic names may use letters, numbers, dots, underscores, and hyphens. |
| `domain_id` | `string \| null` | Profile association used by the event registry. Auto-assigned from the authenticated user's profile on create when omitted; non-admins cannot assign another user's `domain_id`. Must match a user's unique domain ID (`1–64` chars). |
| `event_type` | `string \| null` | Optional exact event type paired with `domain_id` for registry routing. |
| `dynamic` | `boolean` | Allow transforms to override the destination URL via `decisions.endpoint_urls` on authenticated events (`signature_valid` or `auth_token_valid`). Disables batching. Replaying pre-migration token-protected events fails validation because `auth_token_valid` defaults to `0`. Private/internal HTTP(S) hosts are not blocked by default—only grant transform authoring to trusted administrators. |

### Transform Script Sandbox Helpers

Available inside `transform_script`: `payload`, `headers`, `event_type`, `source_name`, `source`, `endpoint`, `router` (including `router.endpoints` on router transforms), `workspace`, `request`, `event`, `delivery`, `context`, plus:
- `getField(path, fallback?)` — safely read nested JSON fields (`'data.object.currency'`, `'items.0.sku'`)
- `matchField(path, opOrValue, value?)` — match using `eq` (default), `neq`, `contains`, `exists`, `not_exists`, `gt`, `gte`, `lt`, `lte`
- `renderTemplate(tpl)` — render `{{source.name}}`-style templates against the same context
- Return `{ payload, headers?, query?, query_string?, decisions? }`. Endpoint transforms honor `decisions.drop` / `reason`. Router transforms also honor include/exclude, delay, defer, max retries, and dedupe. Dropping skips forwarding without consuming retries or opening the circuit breaker.

---

## Cron Jobs

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/cron-jobs` | List cron jobs |
| `POST` | `/api/cron-jobs` | Create job (`target_type`: `http` \| `webhook` \| `sql`) |
| `PUT` | `/api/cron-jobs/:id` | Update job |
| `DELETE` | `/api/cron-jobs/:id` | Delete job |
| `POST` | `/api/cron-jobs/:id/run` | Trigger immediate run |
| `GET` | `/api/cron-jobs/:id/runs` | View last 30 runs |
| `POST` | `/api/cron-jobs/validate` | Validate 5-field UTC cron expression & preview next runs |

See [SQL Cron Job Examples](./cron-sql-examples.md) for copy-paste scripts, and [Cron Jobs & Troubleshooting](./cron-and-troubleshooting.md) for retry and cleanup notes. SQL jobs run as `hookrelay_cron` and may `DELETE` only from `events`.

---

## Settings, Diagnostics & Observability

| Method | Endpoint | Description |
|---|---|---|
| `GET` / `PUT` / `DELETE` | `/api/settings/retry` | Read, update, or reset retry/delivery settings (including `default_max_in_flight`) |
| `GET` / `PUT` / `DELETE` | `/api/settings/retention` | Read, update, or reset PostgreSQL retention settings |
| `POST` | `/api/settings/retention/run` | Trigger immediate cleanup (`{ "vacuum": true }` optional) |
| `GET` | `/api/diagnostics` | Worker status, active pods, spool status, `in_flight_by_endpoint`, queue blockers |
| `POST` | `/api/diagnostics/wake` | Force immediate worker dispatch |
| `POST` | `/api/diagnostics/endpoints/:id/reset-circuit` | Close an open circuit breaker and wake workers |
| `POST` | `/api/diagnostics/release-deferred` | Clear deferral timers on pending rows |
| `GET` | `/api/backup/export` | Download `hookrelay-backup-YYYY-MM-DD.json` (sources, endpoints, routers, tokens, settings, cron; `?include_pending_events=true` & `?include_secrets=true` optional; never exports delivered events) |
| `POST` | `/api/backup/import` | Restore config idempotently (`{ backup, import_pending_events }`; strictly ignores any delivered/`success` rows) |
| `GET` | `/api/stats` | Aggregate metrics. Optional `from` / `to` ISO timestamps scope totals and volume buckets; omitted range keeps all-time totals with a 24h chart. Same query params apply to `/api/stats/breakdown`, `/api/stats/sources/:id` (including linked endpoint totals), and `/api/stats/endpoints/:id`. |
| `GET` | `/api/stream` | SSE real-time coalesced updates (5s batch) |
| `GET` | `/metrics` | Prometheus metrics (`text/plain; version=0.0.4`). Auth: `HOOKRELAY_METRICS_API_KEY` as Bearer or `X-API-Key`. See [Prometheus Metrics](./metrics.md). |

---

## Supported Webhook Providers

| Provider | Header Verified | Algorithm | Notes |
|---|---|---|---|
| `stripe` | `Stripe-Signature` | HMAC-SHA256 | Validates timestamp tolerance (5 min) |
| `github` | `X-Hub-Signature-256` | HMAC-SHA256 | Hex digest with `sha256=` prefix |
| `twilio` | `X-Twilio-Signature` | HMAC-SHA1 | Standard Twilio request signature |
| `shopify` | `X-Shopify-Hmac-Sha256` | HMAC-SHA256 | Base64 digest |
| `generic` | `X-Webhook-Signature` or `X-Signature` | HMAC-SHA256 | Hex digest |
