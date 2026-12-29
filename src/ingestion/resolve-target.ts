import type { Pool } from 'pg';
import { cachedFetch } from '../cache.js';
import { systemState } from '../system-state.js';

const lastKnownTargets = new Map<string, string>();

/**
 * Resolve the uniform 3-segment webhook URL `/webhook/:domain_id/:workspace/:source`.
 * Matches the organization by either its `domain_id` or `slug` (case-insensitive).
 * Common pool sources live in `org_site_admin` (domain_id `pool`, workspace `default`),
 * so `/webhook/pool/default/:source` resolves through the same handler.
 *
 * During recovery mode, serves strictly from cached/last-known target mappings so
 * isolated ingest never touches PostgreSQL while buffering into WAL.
 */
export async function resolveOrgWorkspaceWebhookTarget(
  db: Pool,
  orgOrDomain: string,
  workspaceSlug: string,
): Promise<string | null> {
  const orgKey = orgOrDomain.trim().toLowerCase();
  const wsKey = workspaceSlug.trim().toLowerCase();
  if (!orgKey || !wsKey) return null;

  const mapKey = `${orgKey}:${wsKey}`;
  if (systemState.isRecovery()) {
    const known = lastKnownTargets.get(mapKey);
    if (known) return known;
  }

  const resolved = await cachedFetch<string | null>({
    l1Key: `wstarget:${orgKey}:${wsKey}`,
    l1TtlMs: systemState.isRecovery() ? 300_000 : 5_000,
    redisVersionScope: 'wsver:global',
    redisKeyForVersion: (v) => `wstarget:${orgKey}:${wsKey}:${v}`,
    redisTtlSec: 300,
    negativeTtlSec: 5,
    loader: async () => {
      if (systemState.isRecovery()) {
        return lastKnownTargets.get(mapKey) ?? null;
      }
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

  if (resolved) {
    lastKnownTargets.set(mapKey, resolved);
  }
  return resolved;
}
