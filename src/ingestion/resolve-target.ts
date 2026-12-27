import type { Pool } from 'pg';

/**
 * Resolve a 3-segment webhook URL `/webhook/:orgOrDomain/:workspace/:source`.
 * Matches the organization by either its `domain_id` or `slug` (case-insensitive).
 */
export async function resolveOrgWorkspaceWebhookTarget(
  db: Pool,
  orgOrDomain: string,
  workspaceSlug: string,
): Promise<string | null> {
  const orgKey = orgOrDomain.trim().toLowerCase();
  const wsKey = workspaceSlug.trim().toLowerCase();
  if (!orgKey || !wsKey) return null;

  const res = await db.query<{ id: string }>(
    `SELECT w.id
     FROM workspaces w
     JOIN organizations o ON o.id = w.organization_id
     WHERE (LOWER(o.domain_id) = $1 OR LOWER(o.slug) = $1)
       AND LOWER(w.slug) = $2
     LIMIT 1`,
    [orgKey, wsKey],
  );
  return res.rows[0]?.id ?? null;
}

/**
 * Resolve a 2-segment webhook URL `/webhook/:segment/:source`.
 * Resolution order:
 * 1. Exact internal workspace ID (`ws_...`).
 * 2. Organization matched by `domain_id` or `slug` -> its default workspace (`is_default = 1`).
 * 3. Legacy fallback: workspace slug inside `org_default` (e.g. `/webhook/billing/stripe`).
 */
export async function resolveTwoSegmentWebhookTarget(
  db: Pool,
  segment: string,
): Promise<string | null> {
  const key = segment.trim().toLowerCase();
  if (!key) return null;

  if (key.startsWith('ws_')) {
    const res = await db.query<{ id: string }>(
      'SELECT id FROM workspaces WHERE id = $1 LIMIT 1',
      [segment.trim()],
    );
    return res.rows[0]?.id ?? null;
  }

  const orgRes = await db.query<{ id: string }>(
    `SELECT w.id
     FROM organizations o
     JOIN workspaces w ON w.organization_id = o.id AND w.is_default = 1
     WHERE LOWER(o.domain_id) = $1 OR LOWER(o.slug) = $1
     LIMIT 1`,
    [key],
  );
  if (orgRes.rows[0]) {
    return orgRes.rows[0].id;
  }

  const wsRes = await db.query<{ id: string }>(
    `SELECT id
     FROM workspaces
     WHERE organization_id = 'org_default' AND LOWER(slug) = $1
     LIMIT 1`,
    [key],
  );
  return wsRes.rows[0]?.id ?? null;
}
