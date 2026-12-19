/**
 * The schema for organizations and access rules, phase 1: tables and columns
 * only, nothing reads them yet.
 *
 * Two claims, checked without a database:
 *
 * 1. Every existing table that gains `organization_id` gains it nullable,
 *    with no default, referencing `organizations`. Null means the personal
 *    space, so every row written before this ships, and every row written
 *    by today's code, is personal with no backfill.
 * 2. The migration that adds it is additive: it creates tables, adds
 *    columns, creates indexes and adds foreign keys, and does nothing else.
 *    No DROP, no change to an existing column, no data written. The unique
 *    keys that will gain the column are replaced in a later phase, not here.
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

    it(`${config.name} has no index or unique key on organization_id yet`, () => {
      const indexed = config.indexes.filter((i) =>
        i.config.columns.some((c) => "name" in c && c.name === "organization_id")
      );
      const unique = config.uniqueConstraints.filter((u) =>
        u.columns.some((c) => c.name === "organization_id")
      );
      expect(indexed.map((i) => i.config.name)).toEqual([]);
      expect(unique.map((u) => u.name)).toEqual([]);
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
