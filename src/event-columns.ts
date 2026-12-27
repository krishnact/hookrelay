import type { Pool } from 'pg';
import { parsePathSegments } from './delivery/payload-filter.js';
import type { EventTableColumn } from './types/index.js';
import { toIsoTimestamp } from './timestamps.js';

export const COLUMN_KEY_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MAX_CUSTOM_COLUMNS_PER_SCOPE = 50;
export const MAX_CUSTOM_FIELD_LENGTH = 500;

export interface EventTableColumnDbRow {
  id: string;
  organization_id: string | null;
  organization_name?: string | null;
  organization_domain_id?: string | null;
  source_name: string | null;
  event_type: string | null;
  column_key: string;
  label: string;
  payload_path: string;
  enabled: number | boolean;
  sort_order: number;
  default_width: number | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export function normalizeOptionalScope(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeColumnKey(rawKey: string | undefined | null, label: string): string {
  const source = (rawKey && rawKey.trim() ? rawKey : label).trim().toLowerCase();
  const slug = source
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 64);
  if (!slug || !COLUMN_KEY_REGEX.test(slug)) {
    return `col_${Date.now().toString(36)}`;
  }
  return slug;
}

export function serializeEventTableColumn(row: EventTableColumnDbRow): EventTableColumn {
  return {
    id: row.id,
    organization_id: row.organization_id ?? null,
    organization_name: row.organization_name ?? null,
    organization_domain_id: row.organization_domain_id ?? null,
    source_name: row.source_name ?? null,
    event_type: row.event_type ?? null,
    column_key: row.column_key,
    label: row.label,
    payload_path: row.payload_path,
    enabled: Number(row.enabled) === 1,
    sort_order: Number(row.sort_order ?? 100),
    default_width: row.default_width ?? null,
    created_at: toIsoTimestamp(row.created_at) ?? String(row.created_at),
    updated_at: toIsoTimestamp(row.updated_at) ?? String(row.updated_at),
  };
}

/**
 * Exact wildcard scope matching:
 * NULL organization_id -> applies to all organizations
 * NULL source_name     -> applies to all sources
 * NULL event_type      -> applies to all event types
 */
export function columnMatchesEvent(
  col: Pick<EventTableColumn, 'organization_id' | 'source_name' | 'event_type'>,
  ev: { organization_id?: string | null; source_name?: string | null; event_type?: string | null },
): boolean {
  if (col.organization_id && col.organization_id !== ev.organization_id) return false;
  if (col.source_name && col.source_name.toLowerCase() !== (ev.source_name ?? '').toLowerCase()) return false;
  if (col.event_type && col.event_type.toLowerCase() !== (ev.event_type ?? '').toLowerCase()) return false;
  return true;
}

/**
 * Higher specificity wins when two columns share the same column_key for the same event.
 */
export function columnSpecificity(
  col: Pick<EventTableColumn, 'organization_id' | 'source_name' | 'event_type'>,
): number {
  let score = 0;
  if (col.organization_id) score += 4;
  if (col.source_name) score += 2;
  if (col.event_type) score += 1;
  return score;
}

export function formatCustomFieldValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    text = String(value);
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  return text.length > MAX_CUSTOM_FIELD_LENGTH ? `${text.slice(0, MAX_CUSTOM_FIELD_LENGTH - 1)}…` : text;
}

export async function loadActiveEventColumns(
  db: Pool,
  scope: { organizationId?: string | null; includeAllOrgs?: boolean },
): Promise<EventTableColumn[]> {
  let sql = `
    SELECT c.id, c.organization_id, o.name AS organization_name, o.domain_id AS organization_domain_id,
           c.source_name, c.event_type, c.column_key, c.label, c.payload_path,
           c.enabled, c.sort_order, c.default_width, c.created_at, c.updated_at
    FROM event_table_columns c
    LEFT JOIN organizations o ON o.id = c.organization_id
    WHERE c.enabled = 1
  `;
  const params: unknown[] = [];
  if (!scope.includeAllOrgs) {
    if (scope.organizationId) {
      params.push(scope.organizationId);
      sql += ` AND (c.organization_id IS NULL OR c.organization_id = $1)`;
    } else {
      sql += ` AND c.organization_id IS NULL`;
    }
  }
  sql += ` ORDER BY c.sort_order ASC, c.created_at ASC`;
  const res = await db.query<EventTableColumnDbRow>(sql, params);
  return res.rows.map(serializeEventTableColumn);
}

/**
 * Safely extract custom column values directly from PostgreSQL for only the
 * current page's event IDs. When no enabled custom columns apply, skips reading
 * e.body completely (zero overhead).
 */
export async function extractCustomFieldsForEvents(
  db: Pool,
  events: Array<{
    id: string;
    organization_id?: string | null;
    source_name?: string | null;
    event_type?: string | null;
  }>,
  activeColumns: EventTableColumn[],
): Promise<Map<string, Record<string, string>>> {
  const result = new Map<string, Record<string, string>>();
  if (events.length === 0 || activeColumns.length === 0) return result;

  // Determine which unique payload paths are actually needed by at least one row on this page.
  const pathSegmentsByPath = new Map<string, string[]>();
  const matchedColsByEvent = new Map<string, EventTableColumn[]>();

  for (const ev of events) {
    // If multiple columns share a column_key and match the same event, keep the most specific one.
    const bestByKey = new Map<string, EventTableColumn>();
    for (const col of activeColumns) {
      if (!columnMatchesEvent(col, ev)) continue;
      const prev = bestByKey.get(col.column_key);
      if (!prev || columnSpecificity(col) >= columnSpecificity(prev)) {
        bestByKey.set(col.column_key, col);
      }
    }
    const cols = [...bestByKey.values()];
    if (cols.length === 0) continue;
    matchedColsByEvent.set(ev.id, cols);
    for (const col of cols) {
      if (!pathSegmentsByPath.has(col.payload_path)) {
        const segs = parsePathSegments(col.payload_path);
        if (segs) pathSegmentsByPath.set(col.payload_path, segs);
      }
    }
  }

  if (matchedColsByEvent.size === 0 || pathSegmentsByPath.size === 0) return result;

  const eventIds = [...matchedColsByEvent.keys()];
  const uniquePaths = [...pathSegmentsByPath.entries()];
  const params: unknown[] = [eventIds];
  const selectExprs = uniquePaths.map(([, segs], idx) => {
    const pIdx = idx + 2;
    params.push(segs);
    return `CASE WHEN pg_input_is_valid(e.body, 'jsonb') THEN (e.body::jsonb #> $${pIdx}::text[]) ELSE NULL END AS f_${idx}`;
  });

  const rowsRes = await db.query<Record<string, unknown>>(
    `SELECT e.id, ${selectExprs.join(', ')}
     FROM events e
     WHERE e.id = ANY($1::text[])`,
    params,
  );

  const pathIndex = new Map<string, number>();
  uniquePaths.forEach(([p], idx) => pathIndex.set(p, idx));

  for (const row of rowsRes.rows) {
    const id = String(row.id);
    const cols = matchedColsByEvent.get(id);
    if (!cols) continue;
    const fields: Record<string, string> = {};
    for (const col of cols) {
      const idx = pathIndex.get(col.payload_path);
      if (idx === undefined) continue;
      const formatted = formatCustomFieldValue(row[`f_${idx}`]);
      if (formatted !== null) {
        fields[col.column_key] = formatted;
      }
    }
    if (Object.keys(fields).length > 0) {
      result.set(id, fields);
    }
  }

  return result;
}
