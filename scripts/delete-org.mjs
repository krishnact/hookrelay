#!/usr/bin/env node
/**
 * Safely delete an Organization (and all cascaded workspaces, sources, routers,
 * endpoints, events, memberships, and invitations).
 *
 * Refuses to delete the Site Admin organization (org_site_admin) or the
 * default organization (org_default).
 *
 * Usage:
 *   node scripts/delete-org.mjs                          # interactive mode
 *   node scripts/delete-org.mjs --slug acme              # prompt to confirm
 *   node scripts/delete-org.mjs --domain-id obyw --yes   # non-interactive
 *   node scripts/delete-org.mjs --id org_abc123 --yes
 *
 * Inside Docker Compose:
 *   docker compose exec hookrelay node scripts/delete-org.mjs --slug acme
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import readline from 'node:readline';
import pg from 'pg';

const { Pool } = pg;
const SITE_ADMIN_ORG_ID = 'org_site_admin';
const DEFAULT_ORG_ID = 'org_default';

function loadEnvFile(filePath) {
  if (!existsSync(filePath)) return;
  const content = readFileSync(filePath, 'utf8');
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function printHelp() {
  console.log(`Usage: node scripts/delete-org.mjs [options]

When run in an interactive terminal with no selector, lists deletable
organizations and prompts you to pick one.

Selection options (provide one):
  --slug <slug>             Organization slug
  --domain-id <id>          Organization 4-letter domain_id
  --id <org_id>             Organization ID (e.g. org_abc123)

Safety & connection options:
  -y, --yes                 Skip confirmation prompt (required in non-interactive mode)
  -d, --db <url>            PostgreSQL connection URL (defaults to DATABASE_URL)
  -h, --help                Show this help

Notes:
  - Cannot delete the Site Admin organization (${SITE_ADMIN_ORG_ID}) or default (${DEFAULT_ORG_ID}).
  - Deleting an organization cascades its workspaces, memberships, invitations,
    sources, routers, endpoints, and events.
  - Users who belong ONLY to the deleted organization are NOT deleted; remove
    them manually if needed.`);
}

function parseArgs(argv) {
  const args = {
    slug: '',
    domainId: '',
    id: '',
    dbUrl: '',
    yes: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--slug' && argv[i + 1]) {
      args.slug = argv[++i];
    } else if (a === '--domain-id' && argv[i + 1]) {
      args.domainId = argv[++i];
    } else if (a === '--id' && argv[i + 1]) {
      args.id = argv[++i];
    } else if ((a === '--db' || a === '-d') && argv[i + 1]) {
      args.dbUrl = argv[++i];
    } else if (a === '--yes' || a === '-y') {
      args.yes = true;
    } else if (a === '--help' || a === '-h') {
      printHelp();
      process.exit(0);
    } else {
      console.error(`Error: unknown or incomplete option "${a}". Use --help for usage.`);
      process.exit(1);
    }
  }
  return args;
}

function promptLine(question) {
  return new Promise((resolvePromise) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(question, (answer) => {
      rl.close();
      resolvePromise(answer.trim());
    });
  });
}

async function fetchOrgWithCounts(pool, whereClause, params) {
  const res = await pool.query(
    `SELECT o.id, o.slug, o.name, o.domain_id, o.is_site_admin, o.status,
            COALESCE(m.cnt, 0)::int AS member_count,
            COALESCE(w.cnt, 0)::int AS workspace_count,
            COALESCE(s.cnt, 0)::int AS source_count,
            COALESCE(r.cnt, 0)::int AS router_count,
            COALESCE(ep.cnt, 0)::int AS endpoint_count,
            COALESCE(ev.cnt, 0)::int AS event_count
     FROM organizations o
     LEFT JOIN (SELECT organization_id, COUNT(*) AS cnt FROM organization_memberships GROUP BY organization_id) m ON m.organization_id = o.id
     LEFT JOIN (SELECT organization_id, COUNT(*) AS cnt FROM workspaces GROUP BY organization_id) w ON w.organization_id = o.id
     LEFT JOIN (SELECT organization_id, COUNT(*) AS cnt FROM sources GROUP BY organization_id) s ON s.organization_id = o.id
     LEFT JOIN (SELECT organization_id, COUNT(*) AS cnt FROM routers GROUP BY organization_id) r ON r.organization_id = o.id
     LEFT JOIN (SELECT organization_id, COUNT(*) AS cnt FROM endpoints GROUP BY organization_id) ep ON ep.organization_id = o.id
     LEFT JOIN (SELECT organization_id, COUNT(*) AS cnt FROM events GROUP BY organization_id) ev ON ev.organization_id = o.id
     ${whereClause}`,
    params,
  );
  return res.rows;
}

async function main() {
  loadEnvFile(resolve(process.cwd(), '.env'));
  const args = parseArgs(process.argv.slice(2));
  const dbUrl = args.dbUrl || process.env.DATABASE_URL;
  if (!dbUrl) {
    console.error('Error: DATABASE_URL is not set. Pass --db <url> or configure .env.');
    process.exit(1);
  }

  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const pool = new Pool({ connectionString: dbUrl });

  try {
    let target = null;

    if (args.id) {
      const rows = await fetchOrgWithCounts(pool, 'WHERE o.id = $1 LIMIT 1', [args.id.trim()]);
      target = rows[0] ?? null;
    } else if (args.slug) {
      const rows = await fetchOrgWithCounts(pool, 'WHERE LOWER(o.slug) = LOWER($1) LIMIT 1', [args.slug.trim()]);
      target = rows[0] ?? null;
    } else if (args.domainId) {
      const rows = await fetchOrgWithCounts(pool, 'WHERE LOWER(o.domain_id) = LOWER($1) LIMIT 1', [args.domainId.trim()]);
      target = rows[0] ?? null;
    } else {
      if (!interactive) {
        console.error('Error: specify --slug, --domain-id, or --id (or run interactively).');
        process.exit(1);
      }

      const deletable = await fetchOrgWithCounts(
        pool,
        'WHERE o.is_site_admin = 0 AND o.id NOT IN ($1, $2) ORDER BY o.name ASC',
        [SITE_ADMIN_ORG_ID, DEFAULT_ORG_ID],
      );

      if (deletable.length === 0) {
        console.log('No deletable organizations found (Site Admin and default organizations are protected).');
        return;
      }

      console.log('\nDeletable organizations:');
      deletable.forEach((o, idx) => {
        console.log(
          `  [${idx + 1}] ${o.name} (slug: ${o.slug}, domain_id: ${o.domain_id}, id: ${o.id}) — ` +
            `${o.member_count}m · ${o.workspace_count}w · ${o.source_count}src · ${o.endpoint_count}ep · ${o.event_count}ev`,
        );
      });

      const pick = await promptLine(`\nSelect organization number [1-${deletable.length}] (blank to cancel): `);
      if (!pick) {
        console.log('Cancelled.');
        return;
      }
      const index = Number.parseInt(pick, 10) - 1;
      if (!Number.isInteger(index) || index < 0 || index >= deletable.length) {
        console.error('Error: invalid selection.');
        process.exit(1);
      }
      target = deletable[index];
    }

    if (!target) {
      console.error('Error: organization not found.');
      process.exit(1);
    }

    if (Number(target.is_site_admin) === 1 || target.id === SITE_ADMIN_ORG_ID) {
      console.error('Error: the Site Admin organization cannot be deleted.');
      process.exit(1);
    }
    if (target.id === DEFAULT_ORG_ID) {
      console.error('Error: the default organization cannot be deleted.');
      process.exit(1);
    }

    console.log('\nOrganization to DELETE (irreversible):');
    console.log(`  ID:         ${target.id}`);
    console.log(`  Name:       ${target.name}`);
    console.log(`  Slug:       ${target.slug}`);
    console.log(`  Domain ID:  ${target.domain_id}`);
    console.log(`  Status:     ${target.status}`);
    console.log(
      `  Cascades:   ${target.member_count} membership(s), ${target.workspace_count} workspace(s), ` +
        `${target.source_count} source(s), ${target.router_count} router(s), ` +
        `${target.endpoint_count} endpoint(s), ${target.event_count} event(s)`,
    );

    if (!args.yes) {
      if (!interactive) {
        console.error('\nError: pass --yes to confirm deletion in non-interactive mode.');
        process.exit(1);
      }
      const typed = await promptLine(
        `\nType "${target.slug}" or "${target.domain_id}" to confirm permanent deletion: `,
      );
      if (typed.toLowerCase() !== target.slug.toLowerCase() && typed.toLowerCase() !== target.domain_id.toLowerCase()) {
        console.log('Confirmation did not match. Cancelled.');
        return;
      }
    }

    await pool.query('BEGIN');
    try {
      await pool.query('DELETE FROM organizations WHERE id = $1', [target.id]);
      await pool.query('COMMIT');
    } catch (err) {
      await pool.query('ROLLBACK');
      throw err;
    }

    console.log(`\nDeleted organization "${target.name}" (${target.slug} / ${target.domain_id}).`);
    console.log('Note: If hookrelay is currently running, restart it (or wait for cache expiry) to clear cached routing state.');
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Failed to delete organization:', err instanceof Error ? err.message : err);
  process.exit(1);
});
