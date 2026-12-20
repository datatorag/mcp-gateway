/**
 * The startup migration guard, without a database: the folder reader against
 * the real migrations folder, the embedded value's parsing, and the three
 * outcomes of the check (applied, missing, unknown) with a stubbed query.
 *
 * The check on a real Postgres is `migration-guard.db.test.ts`.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import {
  embeddedMigration,
  guardMigrations,
  latestMigrationIn,
  missingMigrationLine,
  type ExpectedMigration,
} from "./migration-guard";

const drizzleDir = path.resolve(__dirname, "../../../../packages/db/drizzle");

const EXPECTED: ExpectedMigration = {
  tag: "0038_organizations_access_rules",
  hash: "a".repeat(64),
  createdAt: 1797722330952,
};

function stubDb(execute: () => Promise<unknown>): Database {
  return { execute: vi.fn(execute) } as unknown as Database;
}

const info = vi.fn();
const log = vi.fn();
const warn = vi.fn();
const exit = vi.fn();

beforeEach(() => vi.clearAllMocks());

describe("latestMigrationIn", () => {
  it("names the journal's last entry, with drizzle's hash of its SQL and its when", () => {
    const journal = JSON.parse(readFileSync(path.join(drizzleDir, "meta/_journal.json"), "utf8")) as {
      entries: { tag: string; when: number }[];
    };
    const last = journal.entries[journal.entries.length - 1];
    const sqlText = readFileSync(path.join(drizzleDir, `${last.tag}.sql`));
    expect(latestMigrationIn(drizzleDir)).toEqual({
      tag: last.tag,
      hash: createHash("sha256").update(sqlText.toString()).digest("hex"),
      createdAt: last.when,
    });
  });
});

describe("embeddedMigration", () => {
  it("parses the value the build embeds", () => {
    expect(embeddedMigration(JSON.stringify(EXPECTED))).toEqual(EXPECTED);
  });

  it("is null when nothing was embedded (a run that was not built)", () => {
    expect(embeddedMigration(undefined)).toBeNull();
  });

  it("is null for a value of the wrong shape", () => {
    expect(embeddedMigration(JSON.stringify({ tag: "x" }))).toBeNull();
    expect(embeddedMigration("not json")).toBeNull();
  });
});

describe("guardMigrations", () => {
  it("continues, and says so in one line, when the newest migration is applied", async () => {
    const db = stubDb(async () => [{ applied: 1 }]);
    await guardMigrations({ db, expected: EXPECTED, production: true, info, log, warn, exit });
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith("[db] migration 0038_organizations_access_rules is applied");
    expect(exit).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("logs one line and exits non-zero when the newest migration is missing", async () => {
    const db = stubDb(async () => []);
    await guardMigrations({ db, expected: EXPECTED, production: true, info, log, warn, exit });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      "[db] migration 0038_organizations_access_rules is not applied to this database; apply it before starting this image"
    );
    expect(log.mock.calls[0][0]).toBe(missingMigrationLine(EXPECTED.tag));
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("warns and continues when the check query errors", async () => {
    const db = stubDb(async () => {
      throw new Error("connect ECONNREFUSED");
    });
    await guardMigrations({ db, expected: EXPECTED, production: true, info, log, warn, exit });
    expect(exit).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("connect ECONNREFUSED"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(EXPECTED.tag));
  });

  it("does nothing outside production", async () => {
    const db = stubDb(async () => []);
    await guardMigrations({ db, expected: EXPECTED, production: false, info, log, warn, exit });
    expect(db.execute).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns and continues in production when no migration was embedded", async () => {
    const db = stubDb(async () => []);
    await guardMigrations({ db, expected: null, production: true, info, log, warn, exit });
    expect(db.execute).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
