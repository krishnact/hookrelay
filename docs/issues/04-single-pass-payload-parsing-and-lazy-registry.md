## Summary

During webhook drain, routing, and transformation, the same JSON payload string is repeatedly decoded and parsed across multiple modules:

1. `src/ingestion/wal.ts` and `src/ingestion/spool.ts`:
   - `Buffer.from(envelope.body_base64, 'base64')`
   - `parseBodyEventType(rawBody)` (parses JSON)
   - `rawBody.toString('utf8')` called 3–4 separate times per event
2. `src/delivery/pool-routing.ts`:
   - `extractDomainIdFromRequest()` calls `JSON.parse(body)`
   - `extractPoolEventType()` calls `JSON.parse(body)` a second time
3. `src/delivery/router-dispatch.ts`:
   - `buildEventRegistry(input.routes)` runs on **every** event, allocating null-prototype maps and calling `Object.freeze(...)` recursively—even when no pre-routing hook exists and no `domain_id` query param is present.
   - `payloadEventType(input.body)` calls `JSON.parse(body)` again.
4. `src/delivery/transform.ts` / `src/delivery/worker.ts`:
   - Parses `body` again inside `applyTransform()` and `buildDeliveryContext()` when building templates/transforms.

## Target Files

- `src/ingestion/wal.ts`
- `src/ingestion/spool.ts`
- `src/delivery/pool-routing.ts`
- `src/delivery/router-dispatch.ts`
- `src/delivery/transform.ts`

## Implementation Guide

### 1. Pass a decoded `{ bodyText, parsedBody }` context through drain and dispatch

In `wal.ts` and `spool.ts`:
- Compute `const bodyText = rawBody.toString('utf8');` once per envelope.
- Parse JSON once (already done via `parseBodyEventType(rawBody)`—reuse its `parsed` return value).
- Add optional `parsedBody?: unknown` field to:
  - `CommonPoolEventInput` (`src/delivery/pool-routing.ts`)
  - `DispatchEventInput` (`src/delivery/router-dispatch.ts`)
  - `TransformInput` (`src/delivery/transform.ts`)

Use a sentinel (or separate `bodyParsed?: boolean`) to distinguish "parsed as `null`/primitive" from "not yet parsed", so invalid/non-JSON payloads are not re-parsed either.

### 2. Avoid duplicate `JSON.parse` in `pool-routing.ts`

Refactor `extractDomainIdFromRequest()` and `extractPoolEventType()` to accept an optional `parsedBody?: unknown` (or share a single `extractPoolRoutingMetadata(query, headers, body, parsedBody?)` helper):

```ts
export function extractPoolRoutingMetadata(
  query: string,
  headers: Record<string, string>,
  body: string,
  fallbackEventType: string | null,
  parsedBody?: { parsed: unknown } | null,
): { domainId: string | null; eventType: string | null }
```

- Check query string and `x-hookrelay-domain-id` header first; skip parsing JSON entirely if both `domainId` and `eventType` are already resolved.

### 3. Build `eventRegistry` lazily in `src/delivery/router-dispatch.ts`

In `dispatchEventDeliveries()`:
- Currently lines 155–163 unconditionally call `buildEventRegistry(input.routes)` and `payloadEventType(input.body)`.
- Instead:
  - Compute `const domainId = queryDomainId(input.query ?? '');` first.
  - Check whether a pre-routing hook file even exists for any router in the batch (expose a cheap `hasRoutingHook('pre-routing', routerName)` check in `src/delivery/routing-hooks.ts` that reuses its cached stat/lookup).
  - If `!domainId && !mayHavePreRoutingHook`, skip `buildEventRegistry()` and `payloadEventType()` completely.
  - If needed, construct and freeze `eventRegistry` once per event via a lazy getter.

### 4. Preserve transform mutation isolation

- When passing a pre-parsed object into `applyTransform()` or a VM context, clone only when a transform/hook actually runs (e.g., `structuredClone(parsedBody)` or JSON round-trip inside the VM boundary) so a mutating router transform cannot leak properties into another router or the passthrough fallback.

## Edge Cases & Safety

- **Non-JSON payloads:** Form-encoded, XML, or plain-text webhooks must still fall through cleanly without throwing.
- **Invalid JSON bodies:** Passing `{ parsed: undefined, valid: false }` avoids calling `JSON.parse` repeatedly on malformed payloads.
- **Hook contract:** When a pre-routing hook *does* exist, `platform.eventRegistry` must remain deeply frozen and identical in shape to today.
- **Post-hook body mutation:** If a pre-routing hook modifies `event.body`, clear the cached `parsedBody` before running the router transform.

## Verification

- Existing tests must pass unchanged:
  - `tests/router-dispatch.test.ts`
  - `tests/routing-hooks.test.ts`
  - `tests/transform.test.ts`
  - `tests/phase1-perf.test.ts`
- Add targeted unit tests asserting:
  - `JSON.parse` is called at most once for common-pool routing when `parsedBody` is supplied.
  - `buildEventRegistry` is skipped when no `domain_id` query param and no pre-routing hook are present.
  - Router transform mutations do not leak when `parsedBody` is shared across multiple routers.
