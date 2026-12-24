/**
 * The organization keys migration on a real Postgres.
 *
 * What it changes: `organizations` gains `deleted_at` and a shape check on
 * `slug`; the unique key on `oauth_consents` and the one on
 * `connected_accounts` each gain `organization_id`, NULLS NOT DISTINCT, so
 * one account or one client can have a row in the personal space and a row
 * in each organization. `connected_accounts` also gains a partial unique
 * index: at most one default account per login, space, and service.
 *
 * What it must not change: with `organization_id` null, which is every row
 * today's code writes, two rows for the same account or client collide
 * exactly as before, a null `external_account_id` included. The image
 * running while the migration is applied keeps writing, so its consent
 * insert and its connect are replayed here against the migrated schema.
 *
 * The last block applies the migration alone to a database that stops at
 * the migration before it. Its three timeouts are read back inside its own
 * transaction. Then, through the same migrator, with a reader holding
 * `connected_accounts`: the migration gives up on the lock within seconds
 * and leaves nothing behind. With a login that has two default accounts
 * for one service, it fails on the new index and leaves nothing behind.
 * Once each login has one default per service, it applies cleanly.
 *
 * Gated on a Docker daemon the way the other db suites are.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectedAccounts, oauthConsents, organizations, type Database } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb, testDbUrl } from "../test-utils/db";
import { columnsInSnapshot, drizzleDir, insertWithColumns } from "../test-utils/previous-image";
import { fixtureOrganizationSlug, seedConnection, seedOrganization } from "../test-utils/seed-connection";

vi.mock("../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));

const { upsertServiceAccount } = await import("./connected-accounts");

const MIGRATION_TAG = "0039_organization_keys";
// The snapshot of the migration before it: the schema the image running
// during the migration was built from.
const PREVIOUS_SNAPSHOT = "0038";

const ACCOUNT_KEY = "connected_accounts_space_account_unique";
const CONSENT_KEY = "oauth_consents_space_client_unique";
const DEFAULT_KEY = "connected_accounts_one_default_uq";
const OLD_ACCOUNT_KEY = "uq_user_connector_email_external";
const OLD_CONSENT_KEY = "oauth_consents_user_client_unique";
const SLUG_CHECK = "organizations_slug_shape";

const KEYED_TABLES = ["access_rules", "connected_accounts", "oauth_consents", "organizations"];

// Primary keys, unique keys and checks on KEYED_TABLES, sorted by table then
// name. access_rules is listed to show it has no unique key.
const CONSTRAINTS_AFTER = [
  ["access_rules", "access_rules_pkey", "PRIMARY KEY (id)"],
  ["connected_accounts", "connected_accounts_pkey", "PRIMARY KEY (id)"],
  [
    "connected_accounts",
    ACCOUNT_KEY,
    "UNIQUE NULLS NOT DISTINCT (user_id, organization_id, connector_type, account_email, external_account_id)",
  ],
  ["oauth_consents", "oauth_consents_pkey", "PRIMARY KEY (id)"],
  ["oauth_consents", CONSENT_KEY, "UNIQUE NULLS NOT DISTINCT (user_id, organization_id, client_id)"],
  ["organizations", "organizations_pkey", "PRIMARY KEY (id)"],
  ["organizations", SLUG_CHECK, "CHECK ((slug ~ '^[256789bcdfghjkmnpqrstvwxz]{12}$'::text))"],
  ["organizations", "organizations_slug_unique", "UNIQUE (slug)"],
];

// pg_indexes.indexdef for KEYED_TABLES, sorted by table then index name.
const INDEXES_AFTER = [
  "CREATE INDEX access_rules_organization_idx ON public.access_rules USING btree (organization_id)",
  "CREATE UNIQUE INDEX access_rules_pkey ON public.access_rules USING btree (id)",
  `CREATE UNIQUE INDEX ${DEFAULT_KEY} ON public.connected_accounts USING btree (user_id, organization_id, connector_type) NULLS NOT DISTINCT WHERE is_default`,
  "CREATE UNIQUE INDEX connected_accounts_pkey ON public.connected_accounts USING btree (id)",
  `CREATE UNIQUE INDEX ${ACCOUNT_KEY} ON public.connected_accounts USING btree (user_id, organization_id, connector_type, account_email, external_account_id) NULLS NOT DISTINCT`,
  "CREATE UNIQUE INDEX oauth_consents_pkey ON public.oauth_consents USING btree (id)",
  `CREATE UNIQUE INDEX ${CONSENT_KEY} ON public.oauth_consents USING btree (user_id, organization_id, client_id) NULLS NOT DISTINCT`,
  "CREATE UNIQUE INDEX organizations_pkey ON public.organizations USING btree (id)",
  "CREATE UNIQUE INDEX organizations_slug_unique ON public.organizations USING btree (slug)",
];

const UNIQUE_VIOLATION = "23505";
const CHECK_VIOLATION = "23514";
const LOCK_NOT_AVAILABLE = "55P03";

type PgError = { code?: string; constraint_name?: string; cause?: PgError };

/** The Postgres error a rejected statement carried, wherever the driver or
 * the query builder put it. */
async function pgErrorOf(statement: Promise<unknown>): Promise<PgError> {
  try {
    await statement;
  } catch (err) {
    const error = err as PgError;
    return error.code ? error : (error.cause ?? error);
  }
  throw new Error("the statement succeeded; a Postgres error was expected");
}

const tableList = (tables: string[]) => sql.raw(`(${tables.map((t) => `'${t}'`).join(", ")})`);

async function constraintsOf(db: Database, tables: string[]): Promise<string[][]> {
  const rows = await db.execute(sql`
    SELECT conrelid::regclass::text AS table_name, conname::text AS name, pg_get_constraintdef(oid) AS definition
    FROM pg_constraint
    WHERE contype IN ('p', 'u', 'c') AND conrelid::regclass::text IN ${tableList(tables)}
    ORDER BY 1, 2
  `);
  return rows.map((r) => [String(r.table_name), String(r.name), String(r.definition)]);
}

async function indexNames(db: Database, table: string): Promise<string[]> {
  const rows = await db.execute(sql`
    SELECT indexname::text AS name FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = ${table} ORDER BY indexname
  `);
  return rows.map((r) => String(r.name));
}

async function constraintNames(db: Database, tables: string[]): Promise<string[]> {
  return (await constraintsOf(db, tables)).map(([, name]) => name);
}

const dockerAvailable = isDockerAvailable();

describe.skipIf(!dockerAvailable)("the organization keys migration", () => {
  let db: Database;

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  const accountEmail = (userId: string) => `someone-${userId}@example.test`;

  async function accountRows(userId: string): Promise<number> {
    const rows = await db.execute(sql`SELECT count(*)::int AS n FROM connected_accounts WHERE user_id = ${userId}`);
    return Number(rows[0].n);
  }

  async function consentRows(userId: string, clientId: string): Promise<number> {
    const rows = await db.execute(
      sql`SELECT count(*)::int AS n FROM oauth_consents WHERE user_id = ${userId} AND client_id = ${clientId}`
    );
    return Number(rows[0].n);
  }

  describe("the shape it leaves", () => {
    it("leaves exactly these primary keys, unique keys and checks, and none on access_rules but its primary key", async () => {
      expect(await constraintsOf(db, KEYED_TABLES)).toEqual(CONSTRAINTS_AFTER);
    });

    it("leaves exactly these indexes", async () => {
      const rows = await db.execute(sql`
        SELECT indexdef FROM pg_indexes
        WHERE schemaname = 'public' AND tablename IN ${tableList(KEYED_TABLES)}
        ORDER BY tablename, indexname
      `);
      expect(rows.map((r) => r.indexdef)).toEqual(INDEXES_AFTER);
    });

    it("adds organizations.deleted_at as a nullable timestamptz with no default", async () => {
      const rows = await db.execute(sql`
        SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'organizations' AND column_name = 'deleted_at'
      `);
      expect(rows).toEqual([
        { data_type: "timestamp with time zone", is_nullable: "YES", column_default: null },
      ]);
    });
  });

  describe("organizations", () => {
    async function insertWithSlug(slug: string): Promise<string> {
      const id = randomUUID();
      await db.execute(sql`
        INSERT INTO organizations (id, kind, name, slug) VALUES (${id}, 'household', 'Household A', ${slug})
      `);
      return id;
    }

    it("accepts a slug of twelve characters from the alphabet, and the row is not deleted", async () => {
      const id = await insertWithSlug("256789bcdfgh");
      await insertWithSlug("jkmnpqrstvwx");
      await insertWithSlug("zzzzzzzzzzzz");
      const [row] = await db.select().from(organizations).where(eq(organizations.id, id));
      expect(row.slug).toBe("256789bcdfgh");
      expect(row.deletedAt).toBeNull();
    });

    it("accepts the slug the test fixture makes", async () => {
      for (let i = 0; i < 50; i++) expect(fixtureOrganizationSlug()).toMatch(/^[256789bcdfghjkmnpqrstvwxz]{12}$/);
      await expect(seedOrganization(db)).resolves.toEqual(expect.any(String));
    });

    it.each([
      ["eleven characters", "bcdfghjkmnp"],
      ["thirteen characters", "bcdfghjkmnpqr"],
      ["empty", ""],
      ["a vowel", "bcdfghjkmnpa"],
      ["a digit outside the alphabet", "bcdfghjkmnp0"],
      ["a letter outside the alphabet", "bcdfghjkmnpl"],
      ["an uppercase letter", "Bcdfghjkmnpq"],
      ["a hyphen", "bcdfg-hjkmnp"],
      ["a trailing newline", "bcdfghjkmnpq\n"],
      ["a readable name", "household-a"],
    ])("refuses a slug with %s", async (_what, slug) => {
      const error = await pgErrorOf(insertWithSlug(slug));
      expect(error.code).toBe(CHECK_VIOLATION);
      expect(error.constraint_name).toBe(SLUG_CHECK);
    });

    it("keeps a deleted organization's row, so its slug cannot be taken again", async () => {
      const slug = fixtureOrganizationSlug();
      const id = await insertWithSlug(slug);
      await db.update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, id));
      const error = await pgErrorOf(insertWithSlug(slug));
      expect(error.code).toBe(UNIQUE_VIOLATION);
      expect(error.constraint_name).toBe("organizations_slug_unique");
    });
  });

  describe("connected_accounts", () => {
    it("refuses a second personal row for the same account with no external id, as before", async () => {
      const userId = await insertTestUser(db);
      const email = accountEmail(userId);
      await seedConnection(db, { userId, service: "google-workspace", email });
      const error = await pgErrorOf(seedConnection(db, { userId, service: "google-workspace", email, isDefault: false }));
      expect(error.code).toBe(UNIQUE_VIOLATION);
      expect(error.constraint_name).toBe(ACCOUNT_KEY);
      expect(await accountRows(userId)).toBe(1);
    });

    it("refuses a second personal row for the same account and external id, as before", async () => {
      const userId = await insertTestUser(db);
      const email = accountEmail(userId);
      await seedConnection(db, { userId, service: "notion", email, externalAccountId: "workspace-1" });
      const error = await pgErrorOf(
        seedConnection(db, { userId, service: "notion", email, externalAccountId: "workspace-1", isDefault: false })
      );
      expect(error.code).toBe(UNIQUE_VIOLATION);
      expect(error.constraint_name).toBe(ACCOUNT_KEY);
    });

    it("still takes two personal rows under one email when the external ids differ, as before", async () => {
      const userId = await insertTestUser(db);
      const email = accountEmail(userId);
      await seedConnection(db, { userId, service: "notion", email, externalAccountId: "workspace-1" });
      await seedConnection(db, { userId, service: "notion", email, externalAccountId: "workspace-2", isDefault: false });
      // A row with no external id is a third value, not a match for either.
      await seedConnection(db, { userId, service: "notion", email, isDefault: false });
      expect(await accountRows(userId)).toBe(3);
    });

    it("takes the same account in the personal space and in an organization", async () => {
      const userId = await insertTestUser(db);
      const email = accountEmail(userId);
      const organizationId = await seedOrganization(db);
      await seedConnection(db, { userId, service: "google-workspace", email });
      await seedConnection(db, { userId, service: "google-workspace", email, organizationId });
      await seedConnection(db, { userId, service: "notion", email, externalAccountId: "workspace-1" });
      await seedConnection(db, { userId, service: "notion", email, externalAccountId: "workspace-1", organizationId });
      expect(await accountRows(userId)).toBe(4);
    });

    it("takes the same account in two organizations", async () => {
      const userId = await insertTestUser(db);
      const email = accountEmail(userId);
      await seedConnection(db, { userId, service: "google-workspace", email, organizationId: await seedOrganization(db) });
      await seedConnection(db, { userId, service: "google-workspace", email, organizationId: await seedOrganization(db) });
      expect(await accountRows(userId)).toBe(2);
    });

    it("refuses a second row for the same account in the same organization", async () => {
      const userId = await insertTestUser(db);
      const email = accountEmail(userId);
      const organizationId = await seedOrganization(db);
      await seedConnection(db, { userId, service: "google-workspace", email, organizationId });
      const noExternalId = await pgErrorOf(
        seedConnection(db, { userId, service: "google-workspace", email, organizationId, isDefault: false })
      );
      expect(noExternalId.code).toBe(UNIQUE_VIOLATION);
      expect(noExternalId.constraint_name).toBe(ACCOUNT_KEY);

      await seedConnection(db, { userId, service: "notion", email, externalAccountId: "workspace-1", organizationId });
      const sameExternalId = await pgErrorOf(
        seedConnection(db, { userId, service: "notion", email, externalAccountId: "workspace-1", organizationId, isDefault: false })
      );
      expect(sameExternalId.code).toBe(UNIQUE_VIOLATION);
      expect(sameExternalId.constraint_name).toBe(ACCOUNT_KEY);
      expect(await accountRows(userId)).toBe(2);
    });
  });

  describe("one default account per login, space, and service", () => {
    const other = (userId: string) => `other-${userId}@example.test`;

    async function defaults(userId: string): Promise<number> {
      const rows = await db.execute(
        sql`SELECT count(*)::int AS n FROM connected_accounts WHERE user_id = ${userId} AND is_default`
      );
      return Number(rows[0].n);
    }

    it("refuses a second default account for the same service in the personal space", async () => {
      const userId = await insertTestUser(db);
      await seedConnection(db, { userId, service: "google-workspace", email: accountEmail(userId), isDefault: true });
      const error = await pgErrorOf(
        seedConnection(db, { userId, service: "google-workspace", email: other(userId), isDefault: true })
      );
      expect(error.code).toBe(UNIQUE_VIOLATION);
      expect(error.constraint_name).toBe(DEFAULT_KEY);
      expect(await accountRows(userId)).toBe(1);
    });

    it("refuses a second default account for the same service in the same organization", async () => {
      const userId = await insertTestUser(db);
      const organizationId = await seedOrganization(db);
      await seedConnection(db, { userId, service: "notion", email: accountEmail(userId), organizationId, isDefault: true });
      const error = await pgErrorOf(
        seedConnection(db, { userId, service: "notion", email: other(userId), organizationId, isDefault: true })
      );
      expect(error.code).toBe(UNIQUE_VIOLATION);
      expect(error.constraint_name).toBe(DEFAULT_KEY);
    });

    it("refuses making a second account the default while the first still is", async () => {
      const userId = await insertTestUser(db);
      await seedConnection(db, { userId, service: "google-workspace", email: accountEmail(userId), isDefault: true });
      const second = await seedConnection(db, { userId, service: "google-workspace", email: other(userId), isDefault: false });
      const error = await pgErrorOf(
        db.update(connectedAccounts).set({ isDefault: true }).where(eq(connectedAccounts.id, second.accountId))
      );
      expect(error.code).toBe(UNIQUE_VIOLATION);
      expect(error.constraint_name).toBe(DEFAULT_KEY);
      expect(await defaults(userId)).toBe(1);
    });

    it("takes a default in the personal space and a default in each organization, same login and service", async () => {
      const userId = await insertTestUser(db);
      const email = accountEmail(userId);
      await seedConnection(db, { userId, service: "google-workspace", email, isDefault: true });
      await seedConnection(db, { userId, service: "google-workspace", email, organizationId: await seedOrganization(db), isDefault: true });
      await seedConnection(db, { userId, service: "google-workspace", email, organizationId: await seedOrganization(db), isDefault: true });
      expect(await defaults(userId)).toBe(3);
    });

    it("takes a default for each service", async () => {
      const userId = await insertTestUser(db);
      const email = accountEmail(userId);
      for (const service of ["google-workspace", "atlassian", "notion"]) {
        await seedConnection(db, { userId, service, email, isDefault: true });
      }
      expect(await defaults(userId)).toBe(3);
    });

    it("takes any number of accounts that are not the default, with or without a default beside them", async () => {
      const userId = await insertTestUser(db);
      for (const n of [1, 2, 3]) {
        await seedConnection(db, { userId, service: "google-workspace", email: `n${n}-${userId}@example.test`, isDefault: false });
      }
      expect(await defaults(userId)).toBe(0);
      await seedConnection(db, { userId, service: "google-workspace", email: accountEmail(userId), isDefault: true });
      expect(await defaults(userId)).toBe(1);
      expect(await accountRows(userId)).toBe(4);
    });

    it("takes the same default for two logins", async () => {
      const email = `shared-${randomUUID()}@example.test`;
      await seedConnection(db, { userId: await insertTestUser(db), service: "google-workspace", email, isDefault: true });
      await seedConnection(db, { userId: await insertTestUser(db), service: "google-workspace", email, isDefault: true });
    });
  });

  describe("oauth_consents", () => {
    it("refuses a second personal consent for the same client, as before", async () => {
      const userId = await insertTestUser(db);
      const clientId = `client-${randomUUID()}`;
      await db.insert(oauthConsents).values({ userId, clientId });
      const error = await pgErrorOf(db.insert(oauthConsents).values({ userId, clientId }));
      expect(error.code).toBe(UNIQUE_VIOLATION);
      expect(error.constraint_name).toBe(CONSENT_KEY);
      expect(await consentRows(userId, clientId)).toBe(1);
    });

    it("takes a consent for the same client in the personal space and in each organization", async () => {
      const userId = await insertTestUser(db);
      const clientId = `client-${randomUUID()}`;
      await db.insert(oauthConsents).values({ userId, clientId });
      await db.insert(oauthConsents).values({ userId, clientId, organizationId: await seedOrganization(db) });
      await db.insert(oauthConsents).values({ userId, clientId, organizationId: await seedOrganization(db) });
      expect(await consentRows(userId, clientId)).toBe(3);
    });

    it("refuses a second consent for the same client in the same organization", async () => {
      const userId = await insertTestUser(db);
      const clientId = `client-${randomUUID()}`;
      const organizationId = await seedOrganization(db);
      await db.insert(oauthConsents).values({ userId, clientId, organizationId });
      const error = await pgErrorOf(db.insert(oauthConsents).values({ userId, clientId, organizationId }));
      expect(error.code).toBe(UNIQUE_VIOLATION);
      expect(error.constraint_name).toBe(CONSENT_KEY);
    });
  });

  describe("writes from the image running while the migration is applied", () => {
    const consentColumns = columnsInSnapshot(PREVIOUS_SNAPSHOT, "oauth_consents");
    const accountColumns = columnsInSnapshot(PREVIOUS_SNAPSHOT, "connected_accounts");
    const connectionColumns = columnsInSnapshot(PREVIOUS_SNAPSHOT, "service_connections");

    it("approving a client twice leaves one consent and raises nothing (ON CONFLICT DO NOTHING, no target)", async () => {
      const userId = await insertTestUser(db);
      const clientId = `client-${randomUUID()}`;
      const approve = () =>
        insertWithColumns(
          db,
          "oauth_consents",
          consentColumns,
          { user_id: userId, client_id: clientId },
          sql`ON CONFLICT DO NOTHING`
        );
      await approve();
      await approve();
      expect(await consentRows(userId, clientId)).toBe(1);
      const rows = await db.execute(sql`SELECT organization_id FROM oauth_consents WHERE user_id = ${userId}`);
      expect(rows).toEqual([{ organization_id: null }]);
    });

    it("the consent insert as oauth/consent.ts writes it does the same", async () => {
      const userId = await insertTestUser(db);
      const clientId = `client-${randomUUID()}`;
      const approve = () => db.insert(oauthConsents).values({ userId, clientId }).onConflictDoNothing();
      await approve();
      await approve();
      expect(await consentRows(userId, clientId)).toBe(1);
    });

    /** The connect in connected-accounts.ts, as SQL with that image's
     * columns: look for the personal row, insert both rows when there is
     * none. Returns whether it inserted. */
    async function connect(userId: string, service: string, email: string, externalId: string | null): Promise<boolean> {
      const existing = await db.execute(sql`
        SELECT id FROM connected_accounts
        WHERE user_id = ${userId} AND organization_id IS NULL
          AND connector_type = ${service} AND account_email = ${email}
          AND external_account_id IS NOT DISTINCT FROM ${externalId}
        LIMIT 1
      `);
      if (existing.length > 0) return false;
      await insertAccount(userId, service, email, externalId);
      return true;
    }

    async function insertAccount(userId: string, service: string, email: string, externalId: string | null) {
      const connectionId = randomUUID();
      await insertWithColumns(db, "service_connections", connectionColumns, {
        id: connectionId,
        user_id: userId,
        service,
        scopes: null,
      });
      await insertWithColumns(db, "connected_accounts", accountColumns, {
        user_id: userId,
        connector_type: service,
        account_email: email,
        external_account_id: externalId,
        label: null,
        service_connection_id: connectionId,
        is_default: true,
      });
    }

    it.each([
      ["no external id", "google-workspace", null],
      ["an external id", "notion", "workspace-1"],
    ])("a connect and a reconnect of an account with %s leave one personal row", async (_what, service, externalId) => {
      const userId = await insertTestUser(db);
      const email = accountEmail(userId);
      expect(await connect(userId, service, email, externalId)).toBe(true);
      expect(await connect(userId, service, email, externalId)).toBe(false);
      expect(await accountRows(userId)).toBe(1);
      const rows = await db.execute(sql`SELECT organization_id FROM connected_accounts WHERE user_id = ${userId}`);
      expect(rows).toEqual([{ organization_id: null }]);
    });

    // The two cases below are inserts made with no lock between the look
    // and the write, which is what an image from before the writers' lock
    // does when two connects arrive together. Today's writers take that
    // lock and never reach these keys (`default-account.writers.db.test.ts`).
    it.each([
      ["no external id", "google-workspace", null],
      ["an external id", "notion", "workspace-1"],
    ])("two connects of an account with %s that both saw no row: the second insert is refused", async (_what, service, externalId) => {
      const userId = await insertTestUser(db);
      const email = accountEmail(userId);
      await insertAccount(userId, service, email, externalId);
      // Each saw no account for the service, so each writes a default: the
      // second breaks both keys, and Postgres names whichever it checks first.
      const error = await pgErrorOf(insertAccount(userId, service, email, externalId));
      expect(error.code).toBe(UNIQUE_VIOLATION);
      expect([ACCOUNT_KEY, DEFAULT_KEY]).toContain(error.constraint_name);
      expect(await accountRows(userId)).toBe(1);
    });

    it("two first connects of different accounts of one service that both saw no row: the second insert is refused, where without the index it left two defaults", async () => {
      const userId = await insertTestUser(db);
      await insertAccount(userId, "google-workspace", accountEmail(userId), null);
      const error = await pgErrorOf(insertAccount(userId, "google-workspace", `other-${userId}@example.test`, null));
      expect(error.code).toBe(UNIQUE_VIOLATION);
      expect(error.constraint_name).toBe(DEFAULT_KEY);
      expect(await accountRows(userId)).toBe(1);
    });

    it("upsertServiceAccount, connect then reconnect, leaves one personal row per account", async () => {
      const userId = await insertTestUser(db);
      const email = accountEmail(userId);
      const organizationId = await seedOrganization(db);
      // A row for the same account in an organization is not the personal
      // row: the connect must still insert, and the key must let it.
      await seedConnection(db, { userId, service: "notion", email, externalAccountId: "workspace-1", organizationId });
      const tokens = { access_token: `access-${randomUUID()}` };
      await upsertServiceAccount(db, userId, "google-workspace", email, tokens, null, null);
      await upsertServiceAccount(db, userId, "google-workspace", email, tokens, null, null);
      await upsertServiceAccount(db, userId, "notion", email, tokens, null, null, { externalAccountId: "workspace-1" });
      await upsertServiceAccount(db, userId, "notion", email, tokens, null, null, { externalAccountId: "workspace-1" });
      await upsertServiceAccount(db, userId, "notion", email, tokens, null, null, { externalAccountId: "workspace-2" });
      const personal = await db
        .select({ service: connectedAccounts.connectorType, externalId: connectedAccounts.externalAccountId })
        .from(connectedAccounts)
        .where(and(eq(connectedAccounts.userId, userId), isNull(connectedAccounts.organizationId)));
      expect(personal.map((r) => `${r.service}:${r.externalId}`).sort()).toEqual([
        "google-workspace:null",
        "notion:workspace-1",
        "notion:workspace-2",
      ]);
      expect(await accountRows(userId)).toBe(4);
    });
  });

  describe("applied to a database that stops at the migration before it", () => {
    let client: ReturnType<typeof postgres>;
    let beforeUrl: string;
    let before: Database;
    // Two copies of the migrations folder: one that stops before this
    // migration and one that stops at it, so the second run of the migrator
    // applies this migration and nothing else.
    let folderBefore: string;
    let folderThrough: string;
    const userId = randomUUID();
    const clientId = `client-${randomUUID()}`;

    const swappedTables = ["connected_accounts", "oauth_consents", "organizations"];
    const namesBefore = [
      "connected_accounts_pkey",
      OLD_ACCOUNT_KEY,
      "oauth_consents_pkey",
      OLD_CONSENT_KEY,
      "organizations_pkey",
      "organizations_slug_unique",
    ];

    async function columnExists(table: string, column: string): Promise<boolean> {
      const rows = await before.execute(sql`
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ${table} AND column_name = ${column}
      `);
      return rows.length > 0;
    }

    async function appliedMigrations(): Promise<number> {
      const rows = await before.execute(sql`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`);
      return Number(rows[0].n);
    }

    beforeAll(async () => {
      const journal = JSON.parse(readFileSync(path.join(drizzleDir, "meta/_journal.json"), "utf8")) as {
        entries: { tag: string }[];
      };
      const at = journal.entries.findIndex((e) => e.tag === MIGRATION_TAG);
      expect(at).toBeGreaterThan(0);
      const folderWith = (count: number) => {
        const folder = mkdtempSync(path.join(tmpdir(), "migrations-"));
        const entries = journal.entries.slice(0, count);
        mkdirSync(path.join(folder, "meta"));
        writeFileSync(path.join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
        for (const { tag } of entries) copyFileSync(path.join(drizzleDir, `${tag}.sql`), path.join(folder, `${tag}.sql`));
        return folder;
      };
      folderBefore = folderWith(at);
      folderThrough = folderWith(at + 1);

      // A second database in the test container, built the way the test
      // database is (see test-utils/postgres-setup.ts for the leads table),
      // and named after it: one container serves every file, and in watch
      // mode it serves this one more than once.
      const name = `${new URL(testDbUrl()).pathname.slice(1)}_before`;
      const admin = postgres(testDbUrl(), { max: 1, onnotice: () => {} });
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await admin.end();
      const url = new URL(testDbUrl());
      url.pathname = `/${name}`;
      beforeUrl = url.toString();
      client = postgres(beforeUrl, { onnotice: () => {} });
      before = drizzle(client) as Database;
      await client.unsafe(readFileSync(path.join(drizzleDir, "0004_leads.sql"), "utf8"));
      await migrate(before, { migrationsFolder: folderBefore });

      // Rows of the kinds production holds, written before the migration:
      // a consent, an account with no external id, and two accounts under
      // one email with different external ids. One default per service.
      await before.execute(sql`
        INSERT INTO users (id, email, email_verified) VALUES (${userId}, ${`someone-${userId}@example.test`}, true)
      `);
      await before.execute(sql`INSERT INTO oauth_consents (user_id, client_id) VALUES (${userId}, ${clientId})`);
      for (const [service, externalId, isDefault] of [
        ["google-workspace", null, true],
        ["notion", "workspace-1", true],
        ["notion", "workspace-2", false],
      ] as const) {
        await insertAccountBefore(userId, service, `someone-${userId}@example.test`, externalId, isDefault);
      }
    }, 120_000);

    /** An account written with the columns the tables had before. */
    async function insertAccountBefore(
      owner: string,
      service: string,
      email: string,
      externalId: string | null,
      isDefault: boolean
    ): Promise<string> {
      const connectionId = randomUUID();
      await before.execute(sql`
        INSERT INTO service_connections (id, user_id, service) VALUES (${connectionId}, ${owner}, ${service})
      `);
      const [row] = await before.execute(sql`
        INSERT INTO connected_accounts (user_id, connector_type, account_email, external_account_id, service_connection_id, is_default)
        VALUES (${owner}, ${service}, ${email}, ${externalId}, ${connectionId}, ${isDefault})
        RETURNING id
      `);
      return String(row.id);
    }

    afterAll(async () => {
      await client?.end();
      for (const folder of [folderBefore, folderThrough]) {
        if (folder) rmSync(folder, { recursive: true, force: true });
      }
    });

    it("starts with the old keys and without the column or the check", async () => {
      expect(await constraintNames(before, swappedTables)).toEqual(namesBefore);
      expect(await columnExists("organizations", "deleted_at")).toBe(false);
    });

    it("sets its three timeouts for its own transaction, and for nothing after it", async () => {
      const timeouts = () =>
        sql`SELECT current_setting('lock_timeout') AS lock,
                   current_setting('statement_timeout') AS statement,
                   current_setting('idle_in_transaction_session_timeout') AS idle`;
      // The file's statements, split the way the migrator splits them, run
      // in one transaction that reads the settings after the last statement
      // and is then rolled back.
      const statements = readFileSync(path.join(drizzleDir, `${MIGRATION_TAG}.sql`), "utf8").split(
        "--> statement-breakpoint"
      );
      const rolledBack = new Error("rolled back on purpose");
      let inside: Record<string, unknown> | undefined;
      await expect(
        before.transaction(async (tx) => {
          for (const statement of statements) await tx.execute(sql.raw(statement));
          [inside] = await tx.execute(timeouts());
          throw rolledBack;
        })
      ).rejects.toBe(rolledBack);
      expect(inside).toEqual({ lock: "3s", statement: "30s", idle: "10s" });

      // SET LOCAL ends with the transaction: a later one has the defaults.
      const [after] = await before.transaction((tx) => tx.execute(timeouts()));
      expect(after).toEqual({ lock: "0", statement: "0", idle: "0" });
      expect(await constraintNames(before, swappedTables)).toEqual(namesBefore);
    });

    it(
      "gives up within seconds while a reader holds connected_accounts, and leaves nothing behind",
      async () => {
        const applied = await appliedMigrations();

        // A second connection with an open transaction that has read
        // connected_accounts: it holds ACCESS SHARE, which every ALTER TABLE
        // here must wait for.
        const reader = postgres(beforeUrl, { max: 1, onnotice: () => {} });
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        let holding!: () => void;
        const held = new Promise<void>((resolve) => (holding = resolve));
        const reading = reader.begin(async (tx) => {
          await tx.unsafe("SELECT 1 FROM connected_accounts LIMIT 1");
          holding();
          await released;
        });
        // If the migration waited without a limit this would never end; the
        // reader lets go on its own so the assertions below can fail.
        const giveUp = setTimeout(release, 20_000);
        try {
          await held;
          const started = Date.now();
          const error = await pgErrorOf(migrate(before, { migrationsFolder: folderThrough }));
          const elapsed = Date.now() - started;

          expect(error.code).toBe(LOCK_NOT_AVAILABLE);
          expect(elapsed).toBeGreaterThanOrEqual(2_500);
          expect(elapsed).toBeLessThan(10_000);

          // The statements before the one that waited had already run on
          // organizations and oauth_consents. All of it is undone.
          expect(await constraintNames(before, swappedTables)).toEqual(namesBefore);
          expect(await columnExists("organizations", "deleted_at")).toBe(false);
          expect(await appliedMigrations()).toBe(applied);
        } finally {
          clearTimeout(giveUp);
          release();
          await reading;
          await reader.end();
        }
      },
      60_000
    );

    it("fails over a login with two default accounts for one service, and leaves nothing behind", async () => {
      const applied = await appliedMigrations();
      // The state the new index forbids, which nothing forbade before it.
      const twoDefaults = randomUUID();
      await before.execute(sql`
        INSERT INTO users (id, email, email_verified) VALUES (${twoDefaults}, ${`two-${twoDefaults}@example.test`}, true)
      `);
      await insertAccountBefore(twoDefaults, "google-workspace", `first-${twoDefaults}@example.test`, null, true);
      const second = await insertAccountBefore(twoDefaults, "google-workspace", `second-${twoDefaults}@example.test`, null, true);

      const error = await pgErrorOf(migrate(before, { migrationsFolder: folderThrough }));
      expect(error.code).toBe(UNIQUE_VIOLATION);
      expect(error.constraint_name).toBe(DEFAULT_KEY);

      // The index is the last statement. Every statement before it had run,
      // both key swaps included, and all of it is undone.
      expect(await constraintNames(before, swappedTables)).toEqual(namesBefore);
      expect(await indexNames(before, "connected_accounts")).toEqual(["connected_accounts_pkey", OLD_ACCOUNT_KEY]);
      expect(await columnExists("organizations", "deleted_at")).toBe(false);
      expect(await appliedMigrations()).toBe(applied);

      // One default per login and service again, as the operator's check
      // before applying requires.
      await before.execute(sql`UPDATE connected_accounts SET is_default = false WHERE id = ${second}`);
    });

    it("applies once the reader is gone and each login has one default per service, over the rows already there", async () => {
      const applied = await appliedMigrations();
      await migrate(before, { migrationsFolder: folderThrough });
      expect(await appliedMigrations()).toBe(applied + 1);
      expect(await constraintsOf(before, KEYED_TABLES)).toEqual(CONSTRAINTS_AFTER);
      expect(await indexNames(before, "connected_accounts")).toEqual([DEFAULT_KEY, "connected_accounts_pkey", ACCOUNT_KEY]);
      expect(await columnExists("organizations", "deleted_at")).toBe(true);

      const counts = await before.execute(sql`
        SELECT (SELECT count(*) FROM oauth_consents WHERE user_id = ${userId})::int AS consents,
               (SELECT count(*) FROM connected_accounts WHERE user_id = ${userId})::int AS accounts
      `);
      expect(counts[0]).toEqual({ consents: 1, accounts: 3 });

      // A row written before the migration still blocks its duplicate.
      const consent = await pgErrorOf(
        before.execute(sql`INSERT INTO oauth_consents (user_id, client_id) VALUES (${userId}, ${clientId})`)
      );
      expect(consent.code).toBe(UNIQUE_VIOLATION);
      expect(consent.constraint_name).toBe(CONSENT_KEY);
      const connectionId = randomUUID();
      await before.execute(sql`
        INSERT INTO service_connections (id, user_id, service) VALUES (${connectionId}, ${userId}, 'google-workspace')
      `);
      const account = await pgErrorOf(
        before.execute(sql`
          INSERT INTO connected_accounts (user_id, connector_type, account_email, service_connection_id)
          VALUES (${userId}, 'google-workspace', ${`someone-${userId}@example.test`}, ${connectionId})
        `)
      );
      expect(account.code).toBe(UNIQUE_VIOLATION);
      expect(account.constraint_name).toBe(ACCOUNT_KEY);

      // And a default written before the migration blocks a second one.
      const secondDefault = await pgErrorOf(
        insertAccountBefore(userId, "google-workspace", `other-${userId}@example.test`, null, true)
      );
      expect(secondDefault.code).toBe(UNIQUE_VIOLATION);
      expect(secondDefault.constraint_name).toBe(DEFAULT_KEY);
    });
  });
});
