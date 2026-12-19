/**
 * The organizations and access rules migration on a real Postgres: every
 * migration replayed on a fresh database, then the shape read back from the
 * catalog.
 *
 * What it pins: the new tables exist; every `organization_id` added to an
 * existing table is nullable with no default and references organizations;
 * an insert written the way today's code writes it (no organization named)
 * still succeeds and lands in the personal space; and every index and unique
 * key on those tables is exactly what it was before this migration. The
 * expected index list below was read from a fresh database built from the
 * migrations as they stood before it; the key replacements wait for the next
 * phase, and this list is what will show them.
 *
 * Deleting an organization: what is access (tokens, codes, consents,
 * connections, links, schedules, members, rules, entitlements) cascades;
 * what is history (usage, run cost, skill runs, both audit trails) refuses,
 * so an organization with history cannot be hard-deleted.
 *
 * Deleting a user: their memberships cascade; on both audit trails and on
 * the rows they created, the user column is set to null and the row stays,
 * so the trail keeps that a member joined or left on a date while a deleted
 * account's identity goes.
 *
 * During a deploy the previous image keeps writing against the new schema.
 * Its inserts list the columns of the schema it was built from, which is
 * migration 0037's snapshot, so the hot writes are replayed here with that
 * column list and no organization.
 *
 * Gated on a Docker daemon the way the other db suites are.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { connectLinks, type Database } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../test-utils/db";

const SCOPED_TABLES = [
  "oauth_authorization_codes",
  "oauth_access_tokens",
  "oauth_refresh_tokens",
  "oauth_consents",
  "connected_accounts",
  "service_connections",
  "skill_schedules",
  "skill_runs",
  "usage_events",
  "agent_run_usage",
  "connect_links",
];

const NEW_TABLES = [
  "organizations",
  "organization_members",
  "connector_entitlements",
  "access_rules",
  "access_rule_events",
  "organization_member_events",
];

// pg_indexes.indexdef for SCOPED_TABLES before this migration, sorted by
// table then index name.
const INDEXES_BEFORE = [
  "CREATE UNIQUE INDEX agent_run_usage_pkey ON public.agent_run_usage USING btree (run_id)",
  "CREATE INDEX idx_agent_run_usage_thread ON public.agent_run_usage USING btree (thread_id)",
  "CREATE INDEX idx_agent_run_usage_user_started ON public.agent_run_usage USING btree (user_id, started_at DESC NULLS LAST)",
  "CREATE UNIQUE INDEX connect_links_pkey ON public.connect_links USING btree (id)",
  "CREATE UNIQUE INDEX connect_links_token_hash_unique ON public.connect_links USING btree (token_hash)",
  "CREATE INDEX connect_links_user_idx ON public.connect_links USING btree (user_id)",
  "CREATE UNIQUE INDEX connected_accounts_pkey ON public.connected_accounts USING btree (id)",
  "CREATE UNIQUE INDEX uq_user_connector_email_external ON public.connected_accounts USING btree (user_id, connector_type, account_email, external_account_id) NULLS NOT DISTINCT",
  "CREATE UNIQUE INDEX oauth_access_tokens_pkey ON public.oauth_access_tokens USING btree (id)",
  "CREATE UNIQUE INDEX oauth_access_tokens_token_hash_unique ON public.oauth_access_tokens USING btree (token_hash)",
  "CREATE UNIQUE INDEX oauth_access_tokens_token_unique ON public.oauth_access_tokens USING btree (token)",
  "CREATE UNIQUE INDEX oauth_authorization_codes_code_hash_unique ON public.oauth_authorization_codes USING btree (code_hash)",
  "CREATE UNIQUE INDEX oauth_authorization_codes_code_unique ON public.oauth_authorization_codes USING btree (code)",
  "CREATE UNIQUE INDEX oauth_authorization_codes_pkey ON public.oauth_authorization_codes USING btree (id)",
  "CREATE UNIQUE INDEX oauth_consents_pkey ON public.oauth_consents USING btree (id)",
  "CREATE UNIQUE INDEX oauth_consents_user_client_unique ON public.oauth_consents USING btree (user_id, client_id)",
  "CREATE INDEX idx_oauth_refresh_tokens_family ON public.oauth_refresh_tokens USING btree (family_id)",
  "CREATE INDEX idx_oauth_refresh_tokens_family_live ON public.oauth_refresh_tokens USING btree (family_id) WHERE (revoked_at IS NULL)",
  "CREATE INDEX idx_oauth_refresh_tokens_user ON public.oauth_refresh_tokens USING btree (user_id)",
  "CREATE UNIQUE INDEX oauth_refresh_tokens_pkey ON public.oauth_refresh_tokens USING btree (id)",
  "CREATE UNIQUE INDEX oauth_refresh_tokens_token_hash_unique ON public.oauth_refresh_tokens USING btree (token_hash)",
  "CREATE INDEX idx_service_connections_user_service ON public.service_connections USING btree (user_id, service)",
  "CREATE UNIQUE INDEX service_connections_pkey ON public.service_connections USING btree (id)",
  "CREATE UNIQUE INDEX skill_runs_pkey ON public.skill_runs USING btree (id)",
  "CREATE INDEX skill_runs_schedule_started_idx ON public.skill_runs USING btree (schedule_id, started_at)",
  "CREATE INDEX skill_schedules_due_idx ON public.skill_schedules USING btree (paused, next_run_at)",
  "CREATE UNIQUE INDEX skill_schedules_pkey ON public.skill_schedules USING btree (id)",
  "CREATE UNIQUE INDEX skill_schedules_user_skill_idx ON public.skill_schedules USING btree (user_id, skill_slug)",
  "CREATE INDEX idx_usage_events_created_at ON public.usage_events USING btree (created_at DESC NULLS LAST)",
  "CREATE INDEX idx_usage_events_user_created ON public.usage_events USING btree (user_id, created_at DESC NULLS LAST)",
  "CREATE INDEX idx_usage_events_user_tool_created ON public.usage_events USING btree (user_id, tool_name, created_at DESC NULLS LAST)",
  "CREATE UNIQUE INDEX usage_events_pkey ON public.usage_events USING btree (id)",
];

// ON DELETE for every foreign key from an existing or new table to
// organizations: c = cascade, a = no action.
const ON_DELETE_FROM_ORGANIZATIONS: Record<string, "c" | "a"> = {
  oauth_authorization_codes: "c",
  oauth_access_tokens: "c",
  oauth_refresh_tokens: "c",
  oauth_consents: "c",
  connected_accounts: "c",
  service_connections: "c",
  connect_links: "c",
  skill_schedules: "c",
  organization_members: "c",
  access_rules: "c",
  connector_entitlements: "c",
  usage_events: "a",
  agent_run_usage: "a",
  skill_runs: "a",
  access_rule_events: "a",
  organization_member_events: "a",
};

// ON DELETE for every foreign key from a new table to users, by constraint
// name: c = cascade, n = set null.
const ON_DELETE_FROM_USERS: Record<string, "c" | "n"> = {
  access_rule_events_actor_id_users_id_fk: "n",
  access_rules_created_by_users_id_fk: "n",
  organization_member_events_actor_id_users_id_fk: "n",
  organization_member_events_member_user_id_users_id_fk: "n",
  organization_members_invited_by_users_id_fk: "n",
  organization_members_user_id_users_id_fk: "c",
  organizations_created_by_users_id_fk: "n",
};

/** The columns a table had in the schema the previous image was built from. */
function columnsBeforeOrganizations(table: string): string[] {
  const snapshot = JSON.parse(
    readFileSync(
      path.resolve(__dirname, "../../../../packages/db/drizzle/meta/0037_snapshot.json"),
      "utf8"
    )
  ) as { tables: Record<string, { columns: Record<string, unknown> }> };
  return Object.keys(snapshot.tables[`public.${table}`].columns);
}

/** An INSERT shaped the way the previous image's drizzle writes one: every
 * column it knows, DEFAULT for those not given, organization_id absent. */
async function insertAsPreviousImage(
  db: Database,
  table: string,
  values: Record<string, unknown>
): Promise<void> {
  const columns = columnsBeforeOrganizations(table);
  expect(columns).not.toContain("organization_id");
  for (const name of Object.keys(values)) expect(columns, `${table}.${name}`).toContain(name);
  const list = sql.raw(columns.map((c) => `"${c}"`).join(", "));
  const row = sql.join(
    columns.map((c) => (c in values ? sql`${values[c]}` : sql.raw("DEFAULT"))),
    sql`, `
  );
  await db.execute(sql`INSERT INTO ${sql.raw(`"${table}"`)} (${list}) VALUES (${row})`);
}

async function insertOrganization(db: Database, slugPrefix: string): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`
    INSERT INTO organizations (id, kind, name, slug)
    VALUES (${id}, 'company', 'Example', ${`${slugPrefix}-${id.slice(0, 8)}`})
  `);
  return id;
}

const dockerAvailable = isDockerAvailable();

describe.skipIf(!dockerAvailable)("organizations and access rules schema on a fresh database", () => {
  let db: Database;

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  it("creates the six new tables", async () => {
    const rows = await db.execute(sql`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name IN ${sql.raw(`(${NEW_TABLES.map((t) => `'${t}'`).join(", ")})`)}
    `);
    expect(rows.map((r) => r.table_name).sort()).toEqual([...NEW_TABLES].sort());
  });

  it("adds organization_id to each existing table as a nullable uuid with no default", async () => {
    const rows = await db.execute(sql`
      SELECT table_name, data_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'organization_id'
        AND table_name IN ${sql.raw(`(${SCOPED_TABLES.map((t) => `'${t}'`).join(", ")})`)}
      ORDER BY table_name
    `);
    expect(rows.map((r) => r.table_name)).toEqual([...SCOPED_TABLES].sort());
    for (const row of rows) {
      expect(row.data_type, String(row.table_name)).toBe("uuid");
      expect(row.is_nullable, String(row.table_name)).toBe("YES");
      expect(row.column_default, String(row.table_name)).toBeNull();
    }
  });

  it("each of those columns references organizations(id)", async () => {
    const rows = await db.execute(sql`
      SELECT tc.table_name, ccu.table_name AS ref_table, ccu.column_name AS ref_column
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
      JOIN information_schema.constraint_column_usage ccu
        ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
      WHERE tc.table_schema = 'public' AND tc.constraint_type = 'FOREIGN KEY'
        AND kcu.column_name = 'organization_id'
        AND tc.table_name IN ${sql.raw(`(${SCOPED_TABLES.map((t) => `'${t}'`).join(", ")})`)}
      ORDER BY tc.table_name
    `);
    expect(rows.map((r) => r.table_name)).toEqual([...SCOPED_TABLES].sort());
    for (const row of rows) {
      expect(row.ref_table).toBe("organizations");
      expect(row.ref_column).toBe("id");
    }
  });

  it("leaves every index and unique key on those tables exactly as it was", async () => {
    const rows = await db.execute(sql`
      SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'public'
        AND tablename IN ${sql.raw(`(${SCOPED_TABLES.map((t) => `'${t}'`).join(", ")})`)}
      ORDER BY tablename, indexname
    `);
    expect(rows.map((r) => r.indexdef)).toEqual(INDEXES_BEFORE);
  });

  it("an insert that names no organization still succeeds and is personal", async () => {
    const userId = await insertTestUser(db);
    const [row] = await db
      .insert(connectLinks)
      .values({
        tokenHash: randomUUID(),
        userId,
        provider: "notion",
        path: "tool_result",
        expiresAt: new Date(Date.now() + 60_000),
      })
      .returning();
    expect(row.organizationId).toBeNull();
  });

  it("deleting an organization removes its memberships and its rules", async () => {
    const userId = await insertTestUser(db);
    const orgId = randomUUID();
    await db.execute(sql`
      INSERT INTO organizations (id, kind, name, slug, created_by)
      VALUES (${orgId}, 'company', 'Example', ${`example-${orgId.slice(0, 8)}`}, ${userId})
    `);
    await db.execute(sql`
      INSERT INTO organization_members (organization_id, user_id, role) VALUES (${orgId}, ${userId}, 'owner')
    `);
    await db.execute(sql`
      INSERT INTO access_rules (organization_id, subject_kind, target_kind, target, state, created_by)
      VALUES (${orgId}, 'organization', 'connector', 'notion', 'available', ${userId})
    `);
    await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}`);
    const left = await db.execute(sql`
      SELECT (SELECT count(*) FROM organization_members WHERE organization_id = ${orgId})::int AS members,
             (SELECT count(*) FROM access_rules WHERE organization_id = ${orgId})::int AS rules
    `);
    expect(left[0]).toEqual({ members: 0, rules: 0 });
  });

  it("a user is a member of an organization at most once", async () => {
    const userId = await insertTestUser(db);
    const orgId = randomUUID();
    await db.execute(sql`
      INSERT INTO organizations (id, kind, name, slug) VALUES (${orgId}, 'household', 'Home', ${`home-${orgId.slice(0, 8)}`})
    `);
    await db.execute(sql`
      INSERT INTO organization_members (organization_id, user_id, role) VALUES (${orgId}, ${userId}, 'member')
    `);
    await expect(
      db.execute(sql`
        INSERT INTO organization_members (organization_id, user_id, role) VALUES (${orgId}, ${userId}, 'admin')
      `)
    ).rejects.toThrow();
  });

  it("every foreign key to organizations has the ON DELETE it was given", async () => {
    const rows = await db.execute(sql`
      SELECT conrelid::regclass::text AS table_name, confdeltype
      FROM pg_constraint
      WHERE contype = 'f' AND confrelid = 'public.organizations'::regclass
      ORDER BY 1
    `);
    const actual = Object.fromEntries(rows.map((r) => [String(r.table_name), String(r.confdeltype)]));
    expect(actual).toEqual(ON_DELETE_FROM_ORGANIZATIONS);
  });

  it("every foreign key from a new table to users has the ON DELETE it was given", async () => {
    const rows = await db.execute(sql`
      SELECT conname, confdeltype
      FROM pg_constraint
      WHERE contype = 'f' AND confrelid = 'public.users'::regclass
        AND conrelid::regclass::text IN ${sql.raw(`(${NEW_TABLES.map((t) => `'${t}'`).join(", ")})`)}
      ORDER BY 1
    `);
    const actual = Object.fromEntries(rows.map((r) => [String(r.conname), String(r.confdeltype)]));
    expect(actual).toEqual(ON_DELETE_FROM_USERS);
  });

  it("organization_member_events.member_user_id is nullable", async () => {
    const rows = await db.execute(sql`
      SELECT is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'organization_member_events'
        AND column_name = 'member_user_id'
    `);
    expect(rows).toEqual([{ is_nullable: "YES" }]);
  });

  it("deleting a user who has a member event keeps the event and nulls the member", async () => {
    const userId = await insertTestUser(db);
    const orgId = await insertOrganization(db, "member-left");
    const eventId = randomUUID();
    await db.execute(sql`
      INSERT INTO organization_member_events (id, organization_id, member_user_id, action, to_role)
      VALUES (${eventId}, ${orgId}, ${userId}, 'added', 'member')
    `);
    await db.execute(sql`DELETE FROM users WHERE id = ${userId}`);
    const rows = await db.execute(sql`
      SELECT organization_id, member_user_id, action, to_role
      FROM organization_member_events WHERE id = ${eventId}
    `);
    expect(rows).toEqual([
      { organization_id: orgId, member_user_id: null, action: "added", to_role: "member" },
    ]);
  });

  it("deleting an organization that has a usage row is refused, and the row stays", async () => {
    const userId = await insertTestUser(db);
    const orgId = await insertOrganization(db, "with-usage");
    const usageId = randomUUID();
    await db.execute(sql`
      INSERT INTO usage_events (id, user_id, organization_id, tool_name, status, latency_ms)
      VALUES (${usageId}, ${userId}, ${orgId}, 'notion-mcp__notion_search', 'success', 12)
    `);
    await expect(db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}`)).rejects.toThrow(
      /usage_events_organization_id_organizations_id_fk/
    );
    const left = await db.execute(sql`
      SELECT (SELECT count(*) FROM organizations WHERE id = ${orgId})::int AS orgs,
             (SELECT count(*) FROM usage_events WHERE id = ${usageId} AND organization_id = ${orgId})::int AS usage
    `);
    expect(left[0]).toEqual({ orgs: 1, usage: 1 });
  });

  it("deleting an organization that has an audit event is refused", async () => {
    const userId = await insertTestUser(db);
    const orgId = await insertOrganization(db, "with-events");
    await db.execute(sql`
      INSERT INTO organization_member_events (organization_id, member_user_id, action, to_role)
      VALUES (${orgId}, ${userId}, 'added', 'owner')
    `);
    await expect(db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}`)).rejects.toThrow(
      /organization_member_events_organization_id_organizations_id_fk/
    );
  });

  describe("writes from the previous image, which knows no organization_id", () => {
    it("usage_events, with the columns usage/write.ts sets today", async () => {
      const userId = await insertTestUser(db);
      const id = randomUUID();
      await insertAsPreviousImage(db, "usage_events", {
        id,
        user_id: userId,
        tool_name: "notion-mcp__notion_search",
        connector: "notion",
        account_email: "someone@example.com",
        status: "success",
        latency_ms: 42,
        response_size_bytes: 1024,
        error_message: null,
        service: null,
        method: null,
        resource: null,
        param_names: null,
        argument_names: "query",
        client: "example-client",
      });
      const rows = await db.execute(sql`SELECT organization_id FROM usage_events WHERE id = ${id}`);
      expect(rows).toEqual([{ organization_id: null }]);
    });

    it("oauth_access_tokens, with the columns the token endpoint sets today", async () => {
      const userId = await insertTestUser(db);
      const id = randomUUID();
      const token = randomUUID();
      await insertAsPreviousImage(db, "oauth_access_tokens", {
        id,
        token,
        token_hash: `hash-${token}`,
        client_id: "example-client-id",
        user_id: userId,
        scope: null,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      });
      const rows = await db.execute(sql`SELECT organization_id FROM oauth_access_tokens WHERE id = ${id}`);
      expect(rows).toEqual([{ organization_id: null }]);
    });

    it("connected_accounts (and its service_connections row), with the columns a connect sets today", async () => {
      const userId = await insertTestUser(db);
      const connectionId = randomUUID();
      await insertAsPreviousImage(db, "service_connections", {
        id: connectionId,
        user_id: userId,
        service: "notion",
        scopes: null,
      });
      const accountId = randomUUID();
      await insertAsPreviousImage(db, "connected_accounts", {
        id: accountId,
        user_id: userId,
        connector_type: "notion",
        account_email: "someone@example.com",
        external_account_id: "workspace-1",
        label: "Example workspace",
        service_connection_id: connectionId,
        is_default: true,
      });
      const rows = await db.execute(sql`
        SELECT a.organization_id AS account_org, c.organization_id AS connection_org
        FROM connected_accounts a JOIN service_connections c ON c.id = a.service_connection_id
        WHERE a.id = ${accountId}
      `);
      expect(rows).toEqual([{ account_org: null, connection_org: null }]);
    });
  });
});
