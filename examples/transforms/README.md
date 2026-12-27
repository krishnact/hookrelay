# Transform Script Templates

The Dashboard **Transform Editor** loads all `.js` files in this folder automatically at build time (via Vite `import.meta.glob`), so this directory is the single source of truth for built-in transform templates.

## Metadata Comments

Place these optional directives at the top of any `.js` file (they are stripped when inserted into the editor):

| Directive | Description |
|---|---|
| `// @label: My Template` | Display label shown in the **Templates…** dropdown (defaults to filename) |
| `// @routerOnly: true` | Show only when editing a **router** transform (hidden on endpoint transforms) |
| `// @order: 50` | Numeric sort order in the dropdown (defaults to `100`) |

## Included Templates

| File | Scope | What it demonstrates |
|---|---|---|
| `01-filter-and-drop.js` | Router & Endpoint | Dropping events using `matchField()` and `decisions.drop` |
| `02-enrich-payload.js` | Router & Endpoint | Merging metadata (`source_name`, `event_type`) into the payload |
| `03-reshape-fields.js` | Router & Endpoint | Extracting nested fields & array indices with `getField()` |
| `04-modify-headers.js` | Router & Endpoint | Adding/overriding outbound HTTP headers |
| `05-route-decisions.js` | Router only | `include_endpoints`, `delay_ms`, `max_retries`, and `dedupe_key` |
| `06-random-load-balance.js` | Router only | Splitting deliveries randomly across `router.endpoints` |
| `07-dynamic-endpoint-url.js` | Router only | Per-event URL override from `x-target-url` header with separate `x-target-authorization` destination auth |
| `08-block-after-office-hours.js` | Router only | Timezone-aware, DST-safe office-hours gate using `Intl.DateTimeFormat` and `decisions.defer_until` (delivers when next business hour starts) |
| `09-drop-events-from-yesterday.js` | Router & Endpoint | Dropping stale events from yesterday using **Day.js** (`dayjs().subtract(1, 'day')`, `isSame(..., 'day')`) |
| `10-sla-deadline-and-expiry.js` | Router & Endpoint | Dropping expired events and stamping SLA deadlines & remaining minutes using **Day.js** (`add`, `diff`, `isBefore`) |
| `11-normalize-and-redact-pii.js` | Router & Endpoint | Recursive `snake_case` key normalization, PII masking, and string truncation using **Lodash** (`_`) |
| `12-deduplicate-and-route-by-tier.js` | Router only | Combining `getField()`, `matchField()`, `dedupe_key` / `dedupe_window_ms`, `include_endpoints`, `exclude_endpoints`, `delay_ms`, and `max_retries` |
| `13-query-params-and-templates.js` | Router & Endpoint | Stripping/adding outbound `query` parameters and interpolating metadata with `renderTemplate()` |
| `14-canary-rollout.js` | Router only | Sticky percentage-based canary routing using a deterministic FNV-1a hash |
| `15-format-alert-message.js` | Router & Endpoint | Formatting incoming webhooks into compact alert text using **Lodash** + **Day.js** |

## Dynamic Endpoints Highlight

When an endpoint is marked **Dynamic** (`dynamic: true`), a router or endpoint transform can override its delivery URL per event using `decisions.endpoint_urls`:

- Only honored for **authenticated** events (`signature_valid` or `auth_token_valid`).
- Value must be an absolute `http://` or `https://` URL mapped by `endpoint.id`.
- Batching is automatically disabled on dynamic endpoints so each event can target its own URL.
- Private/internal hosts are not blocked by default — restrict transform authoring to trusted admins.
