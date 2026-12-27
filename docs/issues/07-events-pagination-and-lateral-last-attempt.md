## Summary

The event list endpoint `GET /api/events` (`src/api/events.ts` lines 250–320) currently runs two expensive patterns on every page load:

1. **Correlated subquery per event row** to compute `last_attempt_at`:
   ```sql
   COALESCE(
     (
       SELECT MAX(a.attempted_at)
       FROM delivery_attempts a
       INNER JOIN deliveries d_att ON d_att.id = a.delivery_id
       WHERE d_att.event_id = e.id
     ),
     MAX(CASE WHEN COALESCE(d.attempts, 0) > 0 THEN d.completed_at END)
   ) AS last_attempt_at
   ```
   When combined with the `LEFT JOIN deliveries d ON d.event_id = e.id` and `GROUP BY e.id, ...`, PostgreSQL evaluates this join/aggregate across a broad working set before `LIMIT` / `OFFSET`.
2. **Offset pagination + `COUNT(DISTINCT e.id)`** on the full filtered table:
   - Deep pages (`?page=200`) scan and discard thousands of rows.
   - `COUNT(DISTINCT e.id)` scans all matching events even when the user only needs "page 1 of many" (and becomes expensive when filters match hundreds of thousands of rows).

## Target Files

- `src/api/events.ts` (`GET /api/events`)
- `src/db/schema.ts` (optional denormalized column + index on `events` / `deliveries`)
- `src/delivery/worker.ts` (update denormalized `last_attempt_at` if Option B is chosen)
- `dashboard/src/components/EventList.tsx` (if adopting keyset/cursor pagination)

## Implementation Guide

### Option A — Paginate events first, then aggregate (no schema change, fast win)

Split the query into a tight CTE that selects only the `perPage` event IDs for the current page, and run `deliveries`, `endpoints`, and `delivery_attempts` aggregations **only for those 20–100 rows**:

```sql
WITH page_events AS (
  SELECT e.id, e.event_type, e.received_at, e.signature_valid,
         e.organization_id, e.workspace_id,
         s.name AS source_name, s.provider AS source_provider
  FROM events e
  JOIN sources s ON e.source_id = s.id
  ${whereClause}
  ORDER BY e.received_at DESC, e.id DESC
  LIMIT ${limitParam} OFFSET ${offsetParam}
)
SELECT pe.*,
       COALESCE(w.slug, 'default') AS workspace_slug,
       COALESCE(o.slug, 'default') AS organization_slug,
       COALESCE(o.name, 'Default Organization') AS organization_name,
       COALESCE(o.domain_id, 'default') AS organization_domain_id,
       COALESCE(da.delivery_count, 0) AS delivery_count,
       COALESCE(da.success_count, 0) AS success_count,
       COALESCE(da.failed_count, 0) AS failed_count,
       COALESCE(da.pending_count, 0) AS pending_count,
       COALESCE(da.retrying_count, 0) AS retrying_count,
       COALESCE(da.dead_count, 0) AS dead_count,
       COALESCE(da.transform_failed_count, 0) AS transform_failed_count,
       COALESCE(da.endpoints, '[]'::json) AS endpoints,
       da.last_completed_at,
       da.next_attempt_at,
       COALESCE(att.last_attempt_at, da.fallback_last_attempt_at) AS last_attempt_at
FROM page_events pe
LEFT JOIN workspaces w ON w.id = pe.workspace_id
LEFT JOIN organizations o ON o.id = COALESCE(pe.organization_id, w.organization_id, 'org_default')
LEFT JOIN LATERAL (
  SELECT COUNT(*)::int AS delivery_count,
         COUNT(*) FILTER (WHERE d.status = 'success')::int AS success_count,
         COUNT(*) FILTER (WHERE d.status IN ('failed', 'retrying', 'dead'))::int AS failed_count,
         COUNT(*) FILTER (WHERE d.status = 'pending')::int AS pending_count,
         COUNT(*) FILTER (WHERE d.status = 'retrying')::int AS retrying_count,
         COUNT(*) FILTER (WHERE d.status = 'dead')::int AS dead_count,
         COUNT(*) FILTER (WHERE d.status = 'transform_failed')::int AS transform_failed_count,
         COALESCE(
           json_agg(DISTINCT jsonb_build_object(
             'id', ep.id,
             'name', NULLIF(BTRIM(ep.name), ''),
             'url', ep.url
           )) FILTER (WHERE ep.id IS NOT NULL),
           '[]'::json
         ) AS endpoints,
         MAX(d.completed_at) AS last_completed_at,
         MIN(CASE WHEN d.status IN ('pending', 'retrying') THEN
           COALESCE(GREATEST(d.first_eligible_at, d.next_retry_at), NOW())
         END) AS next_attempt_at,
         MAX(CASE WHEN COALESCE(d.attempts, 0) > 0 THEN d.completed_at END) AS fallback_last_attempt_at
  FROM deliveries d
  LEFT JOIN endpoints ep ON ep.id = d.endpoint_id
  WHERE d.event_id = pe.id
) da ON TRUE
LEFT JOIN LATERAL (
  SELECT MAX(a.attempted_at) AS last_attempt_at
  FROM deliveries d_att
  JOIN delivery_attempts a ON a.delivery_id = d_att.id
  WHERE d_att.event_id = pe.id
) att ON TRUE
ORDER BY pe.received_at DESC, pe.id DESC;
```

- Notice `COUNT(DISTINCT e.id)` in the total query can also become `COUNT(*)` because `JOIN sources s ON e.source_id = s.id` is strictly many-to-one (`sources.id` is PK).

### Option B — Denormalize `last_attempt_at` (optional follow-up if needed)

Add `last_attempt_at TIMESTAMPTZ` to `deliveries` (updated in the batched completion `UPDATE` in `src/delivery/worker.ts`, which Phase 1 already runs via `unnest()`!).
- Then `GET /api/events` never needs to touch `delivery_attempts` at all—`MAX(d.last_attempt_at)` comes straight from the `deliveries` join.

### Option C — Add optional keyset cursor pagination

Support `?cursor=<received_at>|<id>` alongside existing `?page=` so the Dashboard and API consumers can paginate smoothly over deep histories:
- Keep `?page=` intact for backward compatibility with existing API clients.
- Use `(e.received_at, e.id) < ($cursorTs::timestamptz, $cursorId)` backed by a matching index `(organization_id, received_at DESC, id DESC)` / `(workspace_id, received_at DESC, id DESC)`.

## Edge Cases & Safety

- **Tie-breaking:** Always order by `(e.received_at DESC, e.id DESC)` so events arriving in the same millisecond never duplicate or skip between pages.
- **Global admin visibility:** Preserve `canViewAllEvents(request)` behavior (Site Admin org members and Environment Admins see all organizations unless filtering by `organization_id` / `workspace_id`).
- **JSON payload filters:** Keep `pg_input_is_valid(e.body, 'jsonb')` inside `buildEventFilterClause()` untouched so non-JSON payloads never error.

## Verification

- Compare JSON response payloads of old vs. new query on identical seed data (including events with 0 deliveries, multiple deliveries, retries, and `transform_failed` rows).
- Run `EXPLAIN (ANALYZE, BUFFERS)` with 100k+ seeded events and confirm page 1 executes in single-digit milliseconds without touching `delivery_attempts` beyond the current page's deliveries.
- Verify all filters (`source`, `endpoint_id`, `event_type`, `status`, `from`, `to`, `search`, `payload_filter`) return identical totals and ordering.
