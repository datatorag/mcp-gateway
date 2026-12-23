/**
 * The schema for organizations and access rules: tables and columns, which
 * no code reads yet.
 *
 * Two claims, checked without a database:
 *
 * 1. Every existing table with `organization_id` has it nullable, with no
 *    default, referencing `organizations`. Null means the personal space,
 *    which is every existing row and every row an insert that does not name
 *    it writes, with no backfill.
 * 2. The migration that adds it is additive: it creates tables, adds
 *    columns, creates indexes and adds foreign keys, and does nothing else.
 *    No DROP, no change to an existing column, no data written, and no
 *    existing index or unique key changed.
 * 3. The column is in a unique key on exactly two tables, `oauth_consents`
 *    and `connected_accounts`, where a row in an organization must not
 *    collide with the same client or account in the personal space, and in
 *    one index, which allows one default account per login, space, and
 *    service. The migration that makes those runs its statements in an
 *    order that matters, so the order is pinned.
 *
 * The real migration on a real Postgres is `organizations-schema.db.test.ts`.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import {
  agentRunUsage,
  connectLinks,
  connectedAccounts,
  oauthAccessTokens,
  oauthAuthorizationCodes,
  oauthConsents,
  oauthRefreshTokens,
  organizations,
  ORGANIZATION_SLUG_ALPHABET,
  ORGANIZATION_SLUG_LENGTH,
  serviceConnections,
  skillRuns,
  skillSchedules,
  usageEvents,
} from "@datatorag-mcp/db";

const SCOPED_TABLES: PgTable[] = [
  oauthAuthorizationCodes,
  oauthAccessTokens,
  oauthRefreshTokens,
  oauthConsents,
  connectedAccounts,
  serviceConnections,
  skillSchedules,
  skillRuns,
  usageEvents,
  agentRunUsage,
  connectLinks,
];

const MIGRATION_TAG = "0038_organizations_access_rules";
const KEYS_MIGRATION_TAG = "0039_organization_keys";

// The unique keys that include organization_id, by table, with their
// columns in order. organization_id sits second, so a read by user and
// space can use the key's index.
const INDEXES_WITH_ORGANIZATION: Record<string, string[]> = {
  connected_accounts: ["connected_accounts_one_default_uq"],
};

const KEYS_WITH_ORGANIZATION: Record<string, Record<string, string[]>> = {
  oauth_consents: {
    oauth_consents_space_client_unique: ["user_id", "organization_id", "client_id"],
  },
  connected_accounts: {
    connected_accounts_space_account_unique: [
      "user_id",
      "organization_id",
      "connector_type",
      "account_email",
      "external_account_id",
    ],
  },
};
const drizzleDir = path.resolve(__dirname, "../../../../packages/db/drizzle");

describe("organization_id on the existing tables", () => {
  for (const table of SCOPED_TABLES) {
    const config = getTableConfig(table);

    it(`${config.name}.organization_id is nullable, with no default`, () => {
      const column = config.columns.find((c) => c.name === "organization_id");
      expect(column, `${config.name} has no organization_id`).toBeDefined();
      expect(column!.notNull).toBe(false);
      expect(column!.hasDefault).toBe(false);
      expect(column!.getSQLType()).toBe("uuid");
    });

    it(`${config.name}.organization_id references organizations`, () => {
      const fk = config.foreignKeys.find((f) =>
        f.reference().columns.some((c) => c.name === "organization_id")
      );
      expect(fk, `${config.name} has no foreign key on organization_id`).toBeDefined();
      expect(getTableConfig(fk!.reference().foreignTable).name).toBe(getTableConfig(organizations).name);
    });

    it(`${config.name} has organization_id in only the expected index and unique key`, () => {
      const indexed = config.indexes.filter((i) =>
        i.config.columns.some((c) => "name" in c && c.name === "organization_id")
      );
      const unique = config.uniqueConstraints.filter((u) =>
        u.columns.some((c) => c.name === "organization_id")
      );
      expect(indexed.map((i) => i.config.name)).toEqual(INDEXES_WITH_ORGANIZATION[config.name] ?? []);
      expect(Object.fromEntries(unique.map((u) => [u.name, u.columns.map((c) => c.name)]))).toEqual(
        KEYS_WITH_ORGANIZATION[config.name] ?? {}
      );
      // Without NULLS NOT DISTINCT every personal row, whose organization_id
      // is null, would count as different from every other.
      for (const key of unique) expect(key.nullsNotDistinct, key.name).toBe(true);
    });
  }
});

describe(`migration ${MIGRATION_TAG}`, () => {
  const journal = JSON.parse(readFileSync(path.join(drizzleDir, "meta/_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };

  it("is registered in the journal, so the migrator runs it", () => {
    expect(journal.entries.map((e) => e.tag)).toContain(MIGRATION_TAG);
  });

  it("is additive: CREATE TABLE, ADD COLUMN, CREATE INDEX and foreign keys only", () => {
    const text = readFileSync(path.join(drizzleDir, `${MIGRATION_TAG}.sql`), "utf8");
    const statements = text
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements.length).toBeGreaterThan(0);

    const allowed = [
      /^CREATE TABLE "[a-z_]+" \(/,
      /^ALTER TABLE "[a-z_]+" ADD COLUMN "organization_id" uuid;$/,
      /^ALTER TABLE "[a-z_]+" ADD CONSTRAINT "[a-z0-9_]+" FOREIGN KEY \(/,
      /^CREATE (UNIQUE )?INDEX (IF NOT EXISTS )?"[a-z0-9_]+" ON "[a-z_]+" /,
    ];
    const outside = statements.filter((s) => !allowed.some((re) => re.test(s)));
    expect(outside).toEqual([]);

    for (const banned of [/\bDROP\b/i, /\bALTER COLUMN\b/i, /\bUPDATE\b(?! (cascade|no action|set null|restrict))/i, /\bINSERT\b/i, /\bDELETE FROM\b/i, /\bRENAME\b/i, /\bTRUNCATE\b/i]) {
      expect(text, `migration contains ${banned}`).not.toMatch(banned);
    }
  });

  it("adds organization_id to exactly the eleven existing tables", () => {
    const text = readFileSync(path.join(drizzleDir, `${MIGRATION_TAG}.sql`), "utf8");
    const added = [...text.matchAll(/ALTER TABLE "([a-z_]+)" ADD COLUMN "organization_id"/g)].map((m) => m[1]);
    expect(added.sort()).toEqual(SCOPED_TABLES.map((t) => getTableConfig(t).name).sort());
  });
});

describe(`migration ${KEYS_MIGRATION_TAG}`, () => {
  const journal = JSON.parse(readFileSync(path.join(drizzleDir, "meta/_journal.json"), "utf8")) as {
    entries: { tag: string; when: number }[];
  };

  it("is in the journal right after the migration before it, and dated later, so the migrator runs it", () => {
    const at = journal.entries.findIndex((e) => e.tag === KEYS_MIGRATION_TAG);
    expect(at).toBeGreaterThan(0);
    const previous = journal.entries[at - 1];
    expect(previous.tag).toBe(MIGRATION_TAG);
    // The migrator skips an entry whose `when` is not after the newest
    // applied one.
    expect(journal.entries[at].when).toBeGreaterThan(previous.when);
  });

  // The order is the design. The three timeouts come first so they bound
  // every statement after them: how long an ALTER waits for its lock, how
  // long one statement runs, and how long a stalled connection can sit
  // between statements while it holds the locks. On each table the new key
  // is added before the old one is dropped. connected_accounts comes last
  // because every tool call reads it and each ALTER holds its lock until
  // the commit. The one-default index is built under that same lock. NULLS
  // NOT DISTINCT in it is written by hand: the schema cannot say it for an
  // index, and without it two personal defaults for one service would both
  // be allowed.
  it("runs exactly these statements, in this order", () => {
    const text = readFileSync(path.join(drizzleDir, `${KEYS_MIGRATION_TAG}.sql`), "utf8");
    const statements = text.split("--> statement-breakpoint").map((chunk) =>
      chunk
        .split("\n")
        .filter((line) => !line.startsWith("--"))
        .join("\n")
        .trim()
    );
    expect(statements).toEqual([
      `SET LOCAL lock_timeout = '3s';`,
      `SET LOCAL statement_timeout = '30s';`,
      `SET LOCAL idle_in_transaction_session_timeout = '10s';`,
      `ALTER TABLE "organizations" ADD COLUMN "deleted_at" timestamp with time zone;`,
      `ALTER TABLE "organizations" ADD CONSTRAINT "organizations_slug_shape" CHECK ("organizations"."slug" ~ '^[256789bcdfghjkmnpqrstvwxz]{12}$');`,
      `ALTER TABLE "oauth_consents" ADD CONSTRAINT "oauth_consents_space_client_unique" UNIQUE NULLS NOT DISTINCT("user_id","organization_id","client_id");`,
      `ALTER TABLE "oauth_consents" DROP CONSTRAINT "oauth_consents_user_client_unique";`,
      `ALTER TABLE "connected_accounts" ADD CONSTRAINT "connected_accounts_space_account_unique" UNIQUE NULLS NOT DISTINCT("user_id","organization_id","connector_type","account_email","external_account_id");`,
      `ALTER TABLE "connected_accounts" DROP CONSTRAINT "uq_user_connector_email_external";`,
      `CREATE UNIQUE INDEX "connected_accounts_one_default_uq" ON "connected_accounts" USING btree ("user_id","organization_id","connector_type") NULLS NOT DISTINCT WHERE "connected_accounts"."is_default";`,
    ]);
  });

  it("touches no table but those three", () => {
    const text = readFileSync(path.join(drizzleDir, `${KEYS_MIGRATION_TAG}.sql`), "utf8");
    const altered = [...text.matchAll(/(?:ALTER TABLE|INDEX "[a-z_]+" ON) "([a-z_]+)"/g)].map((m) => m[1]);
    expect([...new Set(altered)].sort()).toEqual(["connected_accounts", "oauth_consents", "organizations"]);
  });

  it("the slug check is the shape the schema exports", () => {
    const text = readFileSync(path.join(drizzleDir, `${KEYS_MIGRATION_TAG}.sql`), "utf8");
    expect(text).toContain(`'^[${ORGANIZATION_SLUG_ALPHABET}]{${ORGANIZATION_SLUG_LENGTH}}$'`);
    expect(ORGANIZATION_SLUG_ALPHABET).toHaveLength(25);
    expect(new Set(ORGANIZATION_SLUG_ALPHABET).size).toBe(25);
  });
});
