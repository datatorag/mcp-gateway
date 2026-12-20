/**
 * The startup migration guard on a real Postgres: every migration replayed
 * by drizzle's own migrator, then the guard asked about the newest one in
 * the folder. Passes as migrated; after the newest row is deleted from
 * drizzle.__drizzle_migrations, reports that tag missing.
 *
 * Gated on a Docker daemon the way the other db suites are.
 */

import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { getTestDb, isDockerAvailable, stopTestDb } from "../test-utils/db";
import { guardMigrations, latestMigrationIn, missingMigrationLine } from "./migration-guard";

const drizzleDir = path.resolve(__dirname, "../../../../packages/db/drizzle");
const dockerAvailable = isDockerAvailable();

describe.skipIf(!dockerAvailable)("migration guard on a migrated database", () => {
  let db: Database;

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  it("passes after all migrations", async () => {
    const info = vi.fn();
    const log = vi.fn();
    const warn = vi.fn();
    const exit = vi.fn();
    const expected = latestMigrationIn(drizzleDir);
    await guardMigrations({ db, expected, production: true, info, log, warn, exit });
    expect(info).toHaveBeenCalledWith(`[db] migration ${expected.tag} is applied`);
    expect(exit).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("reports the newest tag missing once its row is deleted", async () => {
    const expected = latestMigrationIn(drizzleDir);
    await db.execute(sql`
      DELETE FROM drizzle.__drizzle_migrations
      WHERE id = (SELECT id FROM drizzle.__drizzle_migrations ORDER BY created_at DESC LIMIT 1)
    `);
    const log = vi.fn();
    const warn = vi.fn();
    const exit = vi.fn();
    await guardMigrations({ db, expected, production: true, log, warn, exit });
    expect(log).toHaveBeenCalledWith(missingMigrationLine(expected.tag));
    expect(exit).toHaveBeenCalledWith(1);
    expect(warn).not.toHaveBeenCalled();
  });
});
