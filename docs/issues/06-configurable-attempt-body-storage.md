## Summary

`src/delivery/attempt-log.ts` currently stores up to **1 MB** of `request_body` and **1 MB** of `response_body` (`ATTEMPT_BODY_LIMIT = 1_000_000`) plus up to **64 KB** of headers for **every single delivery attempt**—including routine `2xx` successes.

At high webhook volume (e.g., 1,000 deliveries/sec with 10 KB payloads), this generates ~20 MB/s of extra PostgreSQL writes, WAL traffic, TOAST table churn, and disk growth, even though `events.body` already stores the original inbound payload.

## Target Files

- `src/delivery/attempt-log.ts`
- `src/delivery/settings.ts` & `src/types/index.ts` (new delivery settings fields)
- `src/db/schema.ts` / Platform Settings API (persist setting)
- `dashboard/src/components/PlatformSettings.tsx` (UI control under **Administration → Platform Settings → Data Retention** or **Limits**)
- `dashboard/src/components/EventDetail.tsx` (show clear hint when body was omitted/truncated by policy)

## Proposed Policy Settings

Add configurable settings (env defaults + Platform Settings UI override):

| Setting | Env Default | Values / Description |
|---|---|---|
| `attempt_body_storage_mode` | `ATTEMPT_BODY_STORAGE_MODE=full` | `'full'` (current behavior), `'failed_only'` (store full bodies only on failed attempts; omit/preview on `2xx`), `'truncated'` (always truncate to limit), `'none'` (never store bodies in `delivery_attempts`) |
| `attempt_success_body_limit` | `ATTEMPT_SUCCESS_BODY_LIMIT=4096` | Max bytes/chars stored for `request_body` / `response_body` on successful attempts when mode is `'failed_only'` or `'truncated'` (0 = omit) |
| `attempt_failure_body_limit` | `ATTEMPT_FAILURE_BODY_LIMIT=1000000` | Max bytes/chars stored on failed attempts (default preserves current `ATTEMPT_BODY_LIMIT = 1_000_000`) |
| `attempt_store_request_body_on_success` | `ATTEMPT_STORE_REQUEST_BODY_ON_SUCCESS=true` | Optional toggle to omit duplicate `request_body` when no transform modified it and `events.body` already holds the exact payload |

## Implementation Guide

### 1. Pass storage policy into `recordDeliveryAttempt` / `recordDeliveryAttemptsBatch`

In `src/delivery/attempt-log.ts`:
- Add an optional `policy?: AttemptStoragePolicy` parameter (defaulting to the current `ATTEMPT_BODY_LIMIT` behavior so existing callers and tests stay unchanged).
- Implement `capBodyForAttempt(value, status, isRequestBody, policy)`:
  - When `mode === 'none'`: return `null`.
  - When `mode === 'failed_only'` and `status === 'success'`: return `capText(value, successLimit)` (or `null` when `successLimit === 0`).
  - When `mode === 'truncated'`: return `capText(value, status === 'success' ? successLimit : failureLimit)`.
  - When truncating, consider appending a clear truncation marker (e.g. store a boolean/note or keep exact text with a length comparison—prefer **not** corrupting JSON previews silently). Better: keep `response_body_truncated` / rely on an explicit metadata column `body_storage_note` or suffix only when configured.
- In `recordDeliveryAttemptsBatch()`, preserve the Phase 1 optimization that snapshots shared request headers/bodies once per HTTP batch.

### 2. Wire into `DeliveryWorker` (`src/delivery/worker.ts`)

Read the active `AttemptStoragePolicy` from `this.getEffectiveSettingsSync()` (already cached and live-updated via `hookrelay_settings_updated`).

### 3. Surface in Platform Settings & Event Detail

- Add the new fields under **Administration → Platform Settings → Data Retention** (`dashboard/src/components/PlatformSettings.tsx`).
- In the attempt inspector UI, if `request_body` or `response_body` is `null` on a `2xx` attempt, display a concise helper note: *"Body omitted by attempt storage policy (see Platform Settings → Data Retention)."*

### 4. Documentation

Update `docs/configuration.md` with the new environment variables and recommended presets for high-throughput deployments (e.g. `ATTEMPT_BODY_STORAGE_MODE=failed_only`, `ATTEMPT_SUCCESS_BODY_LIMIT=1024`).

## Edge Cases & Safety

- **Backward compatibility:** Default `ATTEMPT_BODY_STORAGE_MODE=full` preserves current behavior for fresh installs that rely on full `2xx` response bodies for debugging.
- **Transformed payloads:** If an operator wants to inspect transformed request bodies even on success, keep `attempt_store_request_body_on_success=true` by default or only omit when the event had no router/endpoint transform.
- **Headers & status codes:** Always preserve `status`, `response_status`, `error`, `duration_ms`, `request_method`, `request_url`, and sanitized headers regardless of body mode.

## Verification

- Unit tests in `tests/phase1-perf.test.ts` (or a new `tests/attempt-log.test.ts`) covering all 4 modes for both `success` and `failed` attempts, including batch recording.
- Confirm Dashboard attempt inspector renders gracefully when `request_body` / `response_body` is `null`.
- Measure PG table/WAL growth under `examples/stressTest` with `full` vs `failed_only`.
