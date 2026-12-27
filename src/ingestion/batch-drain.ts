import type { Pool, PoolClient } from 'pg';
import { getPool, withTransaction } from '../db/connection.js';
import { getProvider } from '../providers/registry.js';
import { parseBodyEventType } from './parser.js';
import { loadSourceRoutes } from '../routing.js';
import { dispatchEventDeliveries } from '../delivery/router-dispatch.js';
import { routeCommonPoolEvent } from '../delivery/pool-routing.js';
import type { SpoolEnvelope } from './spool.js';
import type { Source } from '../types/index.js';
import type { EndpointRateLimiter } from '../delivery/rate-limiter.js';
import { deliveryEvents } from '../delivery/worker.js';
import { broadcastSSE, notifyDashboardEventNew } from '../api/sse.js';
import { metrics } from '../metrics.js';

export type DrainOutcome = 'accepted' | 'rejected';
export type BatchDrainHandler = (envelopes: SpoolEnvelope[]) => Promise<DrainOutcome[]>;

export const DEFAULT_DRAIN_BATCH_SIZE = 100;
export const DEFAULT_DRAIN_BATCH_MAX_BYTES = 16 * 1024 * 1024;

export function parseClampedEnvInt(
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function isTransientDbError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return true;
  const e = err as { code?: string; message?: string };
  const code = typeof e.code === 'string' ? e.code : '';
  // PostgreSQL data exception (22xxx) and integrity constraint violation (23xxx)
  // are deterministic per-row errors, not outages.
  if (code.startsWith('22') || code.startsWith('23')) {
    return false;
  }
  if (code.startsWith('08') || code.startsWith('53') || code.startsWith('57') || code.startsWith('40')) {
    return true;
  }
  if (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EPIPE' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN'
  ) {
    return true;
  }
  const msg = typeof e.message === 'string' ? e.message.toLowerCase() : '';
  if (
    msg.includes('connection terminated') ||
    msg.includes('could not connect') ||
    msg.includes('deadlock') ||
    msg.includes('too many clients') ||
    msg.includes('server closed the connection') ||
    msg.includes('econnrefused') ||
    msg.includes('timeout')
  ) {
    return true;
  }
  return false;
}

interface WorkspaceRow {
  id: string;
  slug: string;
  organization_id: string;
}

interface AcceptedCandidate {
  index: number;
  envelope: SpoolEnvelope;
  workspace: WorkspaceRow;
  source: Source;
  bodyText: string;
  eventType: string | null;
  contentType: string | null;
  signatureValid: boolean | null;
  authTokenValid: number;
}

interface InsertedEventMeta {
  candidate: AcceptedCandidate;
  deliveryCount: number;
}

async function resolveWorkspaces(
  db: Pool,
  keys: string[],
): Promise<Map<string, WorkspaceRow>> {
  const uniqueKeys = [...new Set(keys)];
  const map = new Map<string, WorkspaceRow>();
  if (uniqueKeys.length === 0) return map;

  const res = await db.query<WorkspaceRow>(
    `SELECT id, slug, organization_id
     FROM workspaces
     WHERE LOWER(id) = ANY($1::text[])
        OR (organization_id = 'org_default' AND LOWER(slug) = ANY($1::text[]))`,
    [uniqueKeys],
  );
  // Index by LOWER(id) first, then default-org LOWER(slug) without overriding explicit ID matches.
  for (const row of res.rows) {
    map.set(row.id.toLowerCase(), row);
  }
  for (const row of res.rows) {
    if (row.organization_id === 'org_default') {
      const slugKey = row.slug.toLowerCase();
      if (!map.has(slugKey)) map.set(slugKey, row);
    }
  }
  return map;
}

async function resolveSources(
  db: Pool,
  pairs: Array<{ workspaceId: string; sourceName: string }>,
): Promise<Map<string, Source>> {
  const seen = new Set<string>();
  const wsIds: string[] = [];
  const names: string[] = [];
  for (const p of pairs) {
    const key = `${p.workspaceId}\0${p.sourceName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    wsIds.push(p.workspaceId);
    names.push(p.sourceName);
  }

  const map = new Map<string, Source>();
  if (wsIds.length === 0) return map;

  const res = await db.query<Source>(
    `SELECT s.*
     FROM sources s
     JOIN unnest($1::text[], $2::text[]) AS q(workspace_id, name)
       ON s.workspace_id = q.workspace_id AND s.name = q.name
     WHERE s.active = 1`,
    [wsIds, names],
  );
  for (const row of res.rows) {
    map.set(`${row.workspace_id}\0${row.name}`, row);
  }
  return map;
}

async function dispatchCandidate(
  client: PoolClient,
  item: AcceptedCandidate,
): Promise<number> {
  const { envelope, workspace, source, bodyText, eventType, contentType, signatureValid } = item;
  if ((source as Source & { visibility?: string }).visibility === 'pool') {
    const pooled = await routeCommonPoolEvent(client, {
      poolEventId: envelope.event_id,
      poolSourceId: source.id,
      eventType,
      headers: envelope.headers,
      body: bodyText,
      query: envelope.query ?? '',
      contentType,
      signatureValid,
      authTokenValid: envelope.auth_token_valid,
      receivedAt: envelope.received_at,
    });
    return pooled.createdDeliveryIds.length;
  }

  const routes = await loadSourceRoutes(client, workspace.id, source.id);
  const deliveryIds = await dispatchEventDeliveries(client, {
    eventId: envelope.event_id,
    routes,
    receivedAt: envelope.received_at,
    workspace: { id: workspace.id, slug: workspace.slug },
    source: { id: source.id, name: source.name, provider: source.provider },
    eventType,
    headers: envelope.headers,
    body: bodyText,
    query: envelope.query ?? '',
    signatureValid,
    authTokenValid: envelope.auth_token_valid,
    contentType,
  });
  return deliveryIds.length;
}

async function insertAndDispatchBatch(
  candidates: AcceptedCandidate[],
): Promise<{ inserted: InsertedEventMeta[]; totalDeliveries: number }> {
  return withTransaction(async (client) => {
    const ids: string[] = [];
    const orgIds: string[] = [];
    const wsIds: string[] = [];
    const srcIds: string[] = [];
    const eventTypes: Array<string | null> = [];
    const headersList: string[] = [];
    const bodies: string[] = [];
    const queries: string[] = [];
    const contentTypes: Array<string | null> = [];
    const sigVals: Array<number | null> = [];
    const tokVals: number[] = [];
    const receivedAts: string[] = [];

    for (const c of candidates) {
      ids.push(c.envelope.event_id);
      orgIds.push(c.workspace.organization_id);
      wsIds.push(c.workspace.id);
      srcIds.push(c.source.id);
      eventTypes.push(c.eventType);
      headersList.push(JSON.stringify(c.envelope.headers));
      bodies.push(c.bodyText);
      queries.push(c.envelope.query ?? '');
      contentTypes.push(c.contentType);
      sigVals.push(c.signatureValid === null ? null : c.signatureValid ? 1 : 0);
      tokVals.push(c.authTokenValid);
      receivedAts.push(c.envelope.received_at);
    }

    const evInsert = await client.query<{ id: string }>(
      `INSERT INTO events (
         id, organization_id, workspace_id, source_id, event_type,
         headers, body, query, content_type, signature_valid, auth_token_valid, received_at
       )
       SELECT * FROM unnest(
         $1::text[],
         $2::text[],
         $3::text[],
         $4::text[],
         $5::text[],
         $6::text[],
         $7::text[],
         $8::text[],
         $9::text[],
         $10::smallint[],
         $11::smallint[],
         $12::timestamptz[]
       )
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [
        ids,
        orgIds,
        wsIds,
        srcIds,
        eventTypes,
        headersList,
        bodies,
        queries,
        contentTypes,
        sigVals,
        tokVals,
        receivedAts,
      ],
    );

    const insertedSet = new Set(evInsert.rows.map((r) => r.id));
    if (insertedSet.size === 0) {
      return { inserted: [], totalDeliveries: 0 };
    }

    const inserted: InsertedEventMeta[] = [];
    let totalDeliveries = 0;
    let lastWakeEventId = '';
    for (const c of candidates) {
      if (!insertedSet.has(c.envelope.event_id)) continue;
      const deliveryCount = await dispatchCandidate(client, c);
      inserted.push({ candidate: c, deliveryCount });
      if (deliveryCount > 0) {
        totalDeliveries += deliveryCount;
        lastWakeEventId = c.envelope.event_id;
      }
    }

    if (totalDeliveries > 0) {
      await client.query("SELECT pg_notify('hookrelay_queue_wake', $1)", [lastWakeEventId]);
    }
    return { inserted, totalDeliveries };
  });
}

async function emitPostCommitEffects(
  db: Pool,
  inserted: InsertedEventMeta[],
  totalDeliveries: number,
): Promise<void> {
  if (inserted.length === 0) return;

  if (totalDeliveries > 0) {
    deliveryEvents.emit('queue:wake');
  }

  const notifiedWorkspaces = new Map<string, { slug: string; orgId: string }>();
  for (const { candidate, deliveryCount } of inserted) {
    const { envelope, workspace, source, eventType } = candidate;
    metrics.recordEventReceived(envelope.source_name);
    broadcastSSE('event:new', {
      id: envelope.event_id,
      organization_id: workspace.organization_id,
      workspace_id: workspace.id,
      workspace_slug: workspace.slug,
      source_id: source.id,
      source_name: source.name,
      source_provider: source.provider,
      event_type: eventType,
      delivery_count: deliveryCount,
      received_at: envelope.received_at,
    });
    const wsKey = `${workspace.organization_id}\0${workspace.slug}`;
    if (!notifiedWorkspaces.has(wsKey)) {
      notifiedWorkspaces.set(wsKey, { slug: workspace.slug, orgId: workspace.organization_id });
    }
  }

  for (const { slug, orgId } of notifiedWorkspaces.values()) {
    await notifyDashboardEventNew(db, slug, orgId);
  }
}

/**
 * Micro-batched drain from WAL or disk spool into PostgreSQL.
 * Resolves workspaces and sources in bulk, validates envelopes individually,
 * inserts accepted events in one unnest() transaction, emits one pg_notify
 * per batch, and falls back to single-row commits on deterministic data errors.
 */
export async function drainEnvelopeBatchToPostgres(
  envelopes: SpoolEnvelope[],
  opts: {
    logPrefix: string;
    rateLimiter?: EndpointRateLimiter | null;
    db?: Pool;
  },
): Promise<DrainOutcome[]> {
  if (envelopes.length === 0) return [];
  const db = opts.db ?? getPool();
  const outcomes: DrainOutcome[] = new Array<DrainOutcome>(envelopes.length).fill('rejected');

  // 1. Decode payloads and collect unique workspace lookup keys
  const decoded = envelopes.map((envelope) => {
    const rawBody = Buffer.from(envelope.body_base64, 'base64');
    const workspaceKey = (envelope.workspace_slug || 'default').trim().toLowerCase();
    return { envelope, rawBody, workspaceKey };
  });

  const workspaces = await resolveWorkspaces(
    db,
    decoded.map((d) => d.workspaceKey),
  );

  // 2. Collect unique (workspace_id, source_name) pairs for resolved workspaces
  const sourcePairs: Array<{ workspaceId: string; sourceName: string }> = [];
  for (const d of decoded) {
    const ws = workspaces.get(d.workspaceKey);
    if (ws) sourcePairs.push({ workspaceId: ws.id, sourceName: d.envelope.source_name });
  }
  const sources = await resolveSources(db, sourcePairs);

  // 3. Validate each envelope individually without aborting valid siblings
  const accepted: AcceptedCandidate[] = [];
  for (let i = 0; i < decoded.length; i++) {
    const { envelope, rawBody, workspaceKey } = decoded[i];
    const workspace = workspaces.get(workspaceKey);
    if (!workspace) {
      console.warn(
        `[${opts.logPrefix}] Rejected event ${envelope.event_id}: workspace "${workspaceKey}" not found (source "${envelope.source_name}").`,
      );
      continue;
    }

    const source = sources.get(`${workspace.id}\0${envelope.source_name}`);
    if (!source) {
      console.warn(
        `[${opts.logPrefix}] Rejected event ${envelope.event_id}: source "${envelope.source_name}" not found or inactive in workspace "${workspace.slug}" (${workspace.id}).`,
      );
      continue;
    }

    if (envelope.headers['x-hookrelay-http-method'] === 'GET' && Number(source.allow_get) !== 1) {
      console.warn(
        `[${opts.logPrefix}] Rejected event ${envelope.event_id}: GET not allowed on source "${source.name}" (${workspace.id}).`,
      );
      continue;
    }

    if (source.rate_limit_count && source.rate_limit_window_sec && opts.rateLimiter) {
      const rl = await opts.rateLimiter.consume(
        `source:${source.id}`,
        source.rate_limit_count,
        source.rate_limit_window_sec,
      );
      if (!rl.allowed) {
        console.warn(
          `[${opts.logPrefix}] Rejected event ${envelope.event_id}: rate limited on source "${source.name}" (${workspace.id}).`,
        );
        metrics.recordEventRateLimited(envelope.source_name);
        continue;
      }
    }

    const bodyText = rawBody.toString('utf8');
    const { parsed: parsedBody } = parseBodyEventType(rawBody);

    let signatureValid: boolean | null = null;
    if (source.signing_secret) {
      const provider = getProvider(source.provider);
      signatureValid = provider.verify(source.signing_secret, envelope.headers, rawBody);
      if (!signatureValid) {
        console.warn(
          `[${opts.logPrefix}] Rejected event ${envelope.event_id}: invalid ${source.provider} signature on source "${source.name}" (${workspace.id}).`,
        );
        metrics.recordEventInvalidSignature(envelope.source_name);
        continue;
      }
    }

    let eventType: string | null = null;
    try {
      const provider = getProvider(source.provider);
      eventType = provider.extractEventType(envelope.headers, parsedBody ?? bodyText);
    } catch {
      // Optional provider extraction
    }

    outcomes[i] = 'accepted';
    accepted.push({
      index: i,
      envelope,
      workspace,
      source,
      bodyText,
      eventType,
      contentType: envelope.headers['content-type'] ?? null,
      signatureValid,
      authTokenValid: envelope.auth_token_valid ? 1 : 0,
    });
  }

  if (accepted.length === 0) {
    return outcomes;
  }

  // 4. Commit all accepted envelopes in a single transaction, with single-row fallback on data errors
  try {
    const { inserted, totalDeliveries } = await insertAndDispatchBatch(accepted);
    await emitPostCommitEffects(db, inserted, totalDeliveries);
    return outcomes;
  } catch (batchErr) {
    if (accepted.length === 1 || isTransientDbError(batchErr)) {
      throw batchErr;
    }
    console.warn(
      `[${opts.logPrefix}] Batch drain of ${accepted.length} events hit non-transient DB error (${(batchErr as Error).message}); falling back to single-row commits.`,
    );
    const allInserted: InsertedEventMeta[] = [];
    let totalDeliveries = 0;
    for (const candidate of accepted) {
      try {
        const single = await insertAndDispatchBatch([candidate]);
        allInserted.push(...single.inserted);
        totalDeliveries += single.totalDeliveries;
      } catch (rowErr) {
        if (isTransientDbError(rowErr)) {
          throw rowErr;
        }
        console.warn(
          `[${opts.logPrefix}] Rejected malformed event ${candidate.envelope.event_id} during single-row fallback: ${(rowErr as Error).message}`,
        );
        outcomes[candidate.index] = 'rejected';
      }
    }
    await emitPostCommitEffects(db, allInserted, totalDeliveries);
    return outcomes;
  }
}
