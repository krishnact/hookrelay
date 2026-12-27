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

## Dynamic Endpoints Highlight

When an endpoint is marked **Dynamic** (`dynamic: true`), a router or endpoint transform can override its delivery URL per event using `decisions.endpoint_urls`:

- Only honored for **authenticated** events (`signature_valid` or `auth_token_valid`).
- Value must be an absolute `http://` or `https://` URL mapped by `endpoint.id`.
- Batching is automatically disabled on dynamic endpoints so each event can target its own URL.
- Private/internal hosts are not blocked by default — restrict transform authoring to trusted admins.
