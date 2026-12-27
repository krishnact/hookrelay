import type { Pool } from 'pg';
import { cachedFetch } from '../cache.js';

/**
 * Resolve the uniform 3-segment webhook URL `/webhook/:domain_id/:workspace/:source`.
 * Matches the organization by either its `domain_id` or `slug` (case-insensitive).
 * Common pool sources live in `org_site_admin` (domain_id `pool`, workspace `default`),
 * so `/webhook/pool/default/:source` resolves through the same handler.
 */
export async function resolveOrgWorkspaceWebhookTarget(
  db: Pool,
  orgOrDomain: string,
  workspaceSlug: string,
): Promise<string | null> {
  const orgKey = orgOrDomain.trim().toLowerCase();
  const wsKey = workspaceSlug.trim().toLowerCase();
  if (!orgKey || !wsKey) return null;

  return cachedFetch<string | null>({
    l1Key: `wstarget:${orgKey}:${wsKey}`,
    l1TtlMs: 5_000,
    redisVersionScope: 'wsver:global',
    redisKeyForVersion: (v) => `wstarget:${orgKey}:${wsKey}:${v}`,
    redisTtlSec: 300,
    negativeTtlSec: 5,
    loader: async () => {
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
    },
  });
}
