import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { parsePathSegments } from '../delivery/payload-filter.js';
import {
  normalizeColumnKey,
  normalizeOptionalScope,
  serializeEventTableColumn,
  type EventTableColumnDbRow,
} from '../event-columns.js';
import { DEFAULT_ORG_ID, getOrganizationByDomainId, getOrganizationByIdOrSlug } from '../organizations.js';
import { withTransaction } from '../db/connection.js';

const columnPayloadSchema = z.object({
  organization_id: z.string().trim().max(120).nullable().optional(),
  organization_domain_id: z.string().trim().max(64).nullable().optional(),
  source_name: z.string().trim().max(120).nullable().optional(),
  event_type: z.string().trim().max(200).nullable().optional(),
  column_key: z.string().trim().max(64).optional(),
  label: z.string().trim().min(1, 'Column label is required.').max(64),
  payload_path: z
    .string()
    .trim()
    .min(1, 'Payload path is required.')
    .max(200)
    .refine((v) => parsePathSegments(v) !== null, 'Payload path must be a valid dot-notation path (max 12 segments).'),
  enabled: z.boolean().optional(),
  sort_order: z.number().int().min(0).max(10_000).optional(),
  default_width: z.number().int().min(64).max(600).nullable().optional(),
});

const updateColumnSchema = columnPayloadSchema.partial();

const importSchema = z.object({
  mode: z.enum(['merge', 'replace']).default('merge'),
  columns: z.array(columnPayloadSchema).max(200),
});

const SELECT_SQL = `
  SELECT c.id, c.organization_id, o.name AS organization_name, o.domain_id AS organization_domain_id,
         c.source_name, c.event_type, c.column_key, c.label, c.payload_path,
         c.enabled, c.sort_order, c.default_width, c.created_at, c.updated_at
  FROM event_table_columns c
  LEFT JOIN organizations o ON o.id = c.organization_id
`;

function canManageGlobal(request: { authUser?: { is_env_admin?: boolean; is_site_admin_org?: boolean; org_role?: string } }): boolean {
  const u = request.authUser;
  if (!u) return true; // auth disabled
  return Boolean(u.is_env_admin || (u.is_site_admin_org && u.org_role !== 'support'));
}

function activeOrgId(request: { authUser?: { organization_id?: string } }): string {
  return request.authUser?.organization_id ?? DEFAULT_ORG_ID;
}

export const eventColumnRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/event-columns
  // Site Admin (not impersonating) sees all global + org-scoped columns (or filtered by organization_id).
  // Organization members see global (NULL) + their active organization's columns.
  fastify.get('/', async (request) => {
    const query = (request.query ?? {}) as {
      organization_id?: string;
      source_name?: string;
      event_type?: string;
    };
    const isGlobal = canManageGlobal(request);
    const params: unknown[] = [];
    const conditions: string[] = [];

    if (isGlobal) {
      if (query.organization_id === '__global__') {
        conditions.push('c.organization_id IS NULL');
      } else if (typeof query.organization_id === 'string' && query.organization_id.trim()) {
        params.push(query.organization_id.trim());
        conditions.push(`(c.organization_id IS NULL OR c.organization_id = $${params.length})`);
      }
    } else {
      params.push(activeOrgId(request));
      conditions.push(`(c.organization_id IS NULL OR c.organization_id = $${params.length})`);
    }

    if (typeof query.source_name === 'string' && query.source_name.trim()) {
      params.push(query.source_name.trim().toLowerCase());
      conditions.push(`(c.source_name IS NULL OR LOWER(c.source_name) = $${params.length})`);
    }
    if (typeof query.event_type === 'string' && query.event_type.trim()) {
      params.push(query.event_type.trim().toLowerCase());
      conditions.push(`(c.event_type IS NULL OR LOWER(c.event_type) = $${params.length})`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await db.query<EventTableColumnDbRow>(
      `${SELECT_SQL} ${where} ORDER BY c.sort_order ASC, c.created_at ASC`,
      params,
    );
    return { columns: res.rows.map(serializeEventTableColumn) };
  });

  // GET /api/event-columns/export
  fastify.get('/export', async (request, reply) => {
    const isGlobal = canManageGlobal(request);
    const query = (request.query ?? {}) as { organization_id?: string };
    const params: unknown[] = [];
    let where = '';

    if (isGlobal) {
      if (query.organization_id === '__global__') {
        where = 'WHERE c.organization_id IS NULL';
      } else if (typeof query.organization_id === 'string' && query.organization_id.trim()) {
        params.push(query.organization_id.trim());
        where = 'WHERE c.organization_id IS NULL OR c.organization_id = $1';
      }
    } else {
      params.push(activeOrgId(request));
      where = 'WHERE c.organization_id = $1';
    }

    const res = await db.query<EventTableColumnDbRow>(
      `${SELECT_SQL} ${where} ORDER BY c.sort_order ASC, c.created_at ASC`,
      params,
    );
    const columns = res.rows.map((r) => ({
      organization_domain_id: r.organization_domain_id ?? null,
      source_name: r.source_name ?? null,
      event_type: r.event_type ?? null,
      column_key: r.column_key,
      label: r.label,
      payload_path: r.payload_path,
      enabled: Number(r.enabled) === 1,
      sort_order: Number(r.sort_order ?? 100),
      default_width: r.default_width ?? null,
    }));

    const dateTag = new Date().toISOString().slice(0, 10);
    return reply
      .header('Content-Type', 'application/json; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="hookrelay-event-columns-${dateTag}.json"`)
      .send({
        format: 'hookrelay-event-columns',
        version: 1,
        exported_at: new Date().toISOString(),
        columns,
      });
  });

  // POST /api/event-columns/import
  fastify.post('/import', async (request, reply) => {
    const parsed = importSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }
    const isGlobal = canManageGlobal(request);
    const userOrgId = activeOrgId(request);
    const { mode, columns } = parsed.data;

    let created = 0;
    let updated = 0;
    let skipped = 0;
    const errors: string[] = [];

    await withTransaction(async (client) => {
      if (mode === 'replace') {
        if (isGlobal) {
          await client.query('DELETE FROM event_table_columns');
        } else {
          await client.query('DELETE FROM event_table_columns WHERE organization_id = $1', [userOrgId]);
        }
      }

      for (let i = 0; i < columns.length; i++) {
        const item = columns[i];
        let targetOrgId: string | null = null;

        const rawOrgId = normalizeOptionalScope(item.organization_id);
        const rawDomainId = normalizeOptionalScope(item.organization_domain_id);

        if (isGlobal) {
          if (rawOrgId) {
            const org = await getOrganizationByIdOrSlug(client, rawOrgId);
            if (!org) {
              errors.push(`Row ${i + 1} ("${item.label}"): organization "${rawOrgId}" not found.`);
              skipped++;
              continue;
            }
            targetOrgId = org.id;
          } else if (rawDomainId) {
            const org = await getOrganizationByDomainId(client, rawDomainId);
            if (!org) {
              errors.push(`Row ${i + 1} ("${item.label}"): domain_id "${rawDomainId}" not found.`);
              skipped++;
              continue;
            }
            targetOrgId = org.id;
          } else {
            targetOrgId = null; // applies to all organizations
          }
        } else {
          // Non-Site-Admin imports always scope to their own organization.
          targetOrgId = userOrgId;
        }

        const sourceName = normalizeOptionalScope(item.source_name);
        const eventType = normalizeOptionalScope(item.event_type);
        const columnKey = normalizeColumnKey(item.column_key, item.label);
        const enabled = item.enabled === false ? 0 : 1;
        const sortOrder = item.sort_order ?? 100;
        const defaultWidth = item.default_width ?? null;

        const existingRes = await client.query<{ id: string }>(
          `SELECT id FROM event_table_columns
           WHERE organization_id IS NOT DISTINCT FROM $1
             AND COALESCE(LOWER(source_name), '') = COALESCE(LOWER($2), '')
             AND COALESCE(LOWER(event_type), '') = COALESCE(LOWER($3), '')
             AND column_key = $4
           LIMIT 1`,
          [targetOrgId, sourceName, eventType, columnKey],
        );

        if (existingRes.rows[0]) {
          await client.query(
            `UPDATE event_table_columns
             SET label = $1, payload_path = $2, enabled = $3, sort_order = $4,
                 default_width = $5, updated_at = NOW()
             WHERE id = $6`,
            [item.label, item.payload_path, enabled, sortOrder, defaultWidth, existingRes.rows[0].id],
          );
          updated++;
        } else {
          await client.query(
            `INSERT INTO event_table_columns (
               id, organization_id, source_name, event_type, column_key,
               label, payload_path, enabled, sort_order, default_width
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              `ecol_${nanoid(12)}`,
              targetOrgId,
              sourceName,
              eventType,
              columnKey,
              item.label,
              item.payload_path,
              enabled,
              sortOrder,
              defaultWidth,
            ],
          );
          created++;
        }
      }
    });

    return { success: true, created, updated, skipped, errors };
  });

  // POST /api/event-columns
  fastify.post('/', async (request, reply) => {
    const parsed = columnPayloadSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }
    const isGlobal = canManageGlobal(request);
    const data = parsed.data;

    let targetOrgId: string | null = null;
    if (isGlobal) {
      const requested = normalizeOptionalScope(data.organization_id);
      if (requested) {
        const org = await getOrganizationByIdOrSlug(db, requested);
        if (!org) {
          return reply.status(400).send({ error: `Organization "${requested}" not found.` });
        }
        targetOrgId = org.id;
      } else {
        targetOrgId = null; // All organizations
      }
    } else {
      if (data.organization_id === null || data.organization_id === '') {
        return reply.status(403).send({ error: 'Only Site Admin can create columns for all organizations.' });
      }
      targetOrgId = activeOrgId(request);
    }

    const id = `ecol_${nanoid(12)}`;
    const sourceName = normalizeOptionalScope(data.source_name);
    const eventType = normalizeOptionalScope(data.event_type);
    const columnKey = normalizeColumnKey(data.column_key, data.label);

    await db.query(
      `INSERT INTO event_table_columns (
         id, organization_id, source_name, event_type, column_key,
         label, payload_path, enabled, sort_order, default_width
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        id,
        targetOrgId,
        sourceName,
        eventType,
        columnKey,
        data.label,
        data.payload_path,
        data.enabled === false ? 0 : 1,
        data.sort_order ?? 100,
        data.default_width ?? null,
      ],
    );

    const createdRes = await db.query<EventTableColumnDbRow>(`${SELECT_SQL} WHERE c.id = $1`, [id]);
    return reply.status(201).send(serializeEventTableColumn(createdRes.rows[0]));
  });

  // PUT /api/event-columns/:id
  fastify.put<{ Params: { id: string } }>('/:id', async (request, reply) => {
    const parsed = updateColumnSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }
    const existingRes = await db.query<EventTableColumnDbRow>(`${SELECT_SQL} WHERE c.id = $1`, [request.params.id]);
    const existing = existingRes.rows[0];
    if (!existing) {
      return reply.status(404).send({ error: 'Custom column not found.' });
    }

    const isGlobal = canManageGlobal(request);
    if (!isGlobal) {
      if (existing.organization_id === null) {
        return reply.status(403).send({ error: 'Only Site Admin can modify global (all-organization) columns.' });
      }
      if (existing.organization_id !== activeOrgId(request)) {
        return reply.status(404).send({ error: 'Custom column not found.' });
      }
    }

    const data = parsed.data;
    let nextOrgId = existing.organization_id;
    if (isGlobal && 'organization_id' in data) {
      const requested = normalizeOptionalScope(data.organization_id);
      if (requested) {
        const org = await getOrganizationByIdOrSlug(db, requested);
        if (!org) {
          return reply.status(400).send({ error: `Organization "${requested}" not found.` });
        }
        nextOrgId = org.id;
      } else {
        nextOrgId = null;
      }
    }

    const nextSource = 'source_name' in data ? normalizeOptionalScope(data.source_name) : existing.source_name;
    const nextEventType = 'event_type' in data ? normalizeOptionalScope(data.event_type) : existing.event_type;
    const nextLabel = data.label ?? existing.label;
    const nextKey = data.column_key ? normalizeColumnKey(data.column_key, nextLabel) : existing.column_key;
    const nextPath = data.payload_path ?? existing.payload_path;
    const nextEnabled = data.enabled !== undefined ? (data.enabled ? 1 : 0) : Number(existing.enabled);
    const nextSort = data.sort_order ?? Number(existing.sort_order);
    const nextWidth = 'default_width' in data ? (data.default_width ?? null) : existing.default_width;

    await db.query(
      `UPDATE event_table_columns
       SET organization_id = $1, source_name = $2, event_type = $3, column_key = $4,
           label = $5, payload_path = $6, enabled = $7, sort_order = $8, default_width = $9,
           updated_at = NOW()
       WHERE id = $10`,
      [nextOrgId, nextSource, nextEventType, nextKey, nextLabel, nextPath, nextEnabled, nextSort, nextWidth, existing.id],
    );

    const updatedRes = await db.query<EventTableColumnDbRow>(`${SELECT_SQL} WHERE c.id = $1`, [existing.id]);
    return serializeEventTableColumn(updatedRes.rows[0]);
  });

  // DELETE /api/event-columns/:id
  fastify.delete<{ Params: { id: string } }>('/:id', async (request, reply) => {
    const existingRes = await db.query<{ id: string; organization_id: string | null }>(
      'SELECT id, organization_id FROM event_table_columns WHERE id = $1',
      [request.params.id],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      return reply.status(404).send({ error: 'Custom column not found.' });
    }
    const isGlobal = canManageGlobal(request);
    if (!isGlobal) {
      if (existing.organization_id === null) {
        return reply.status(403).send({ error: 'Only Site Admin can delete global (all-organization) columns.' });
      }
      if (existing.organization_id !== activeOrgId(request)) {
        return reply.status(404).send({ error: 'Custom column not found.' });
      }
    }

    await db.query('DELETE FROM event_table_columns WHERE id = $1', [existing.id]);
    return { success: true, id: existing.id };
  });
};
