/**
 * The startup migration guard: a new image started before its migration
 * stops before it listens, instead of serving errors on every query that
 * reads a column the database does not have yet.
 *
 * What the image expects is the newest entry in the drizzle journal it was
 * built from. The image ships no migrations folder, so the build embeds that
 * entry (tsup.config.ts calls `latestMigrationIn` and defines it); the
 * running server reads it through `embeddedMigration`.
 *
 * "Applied" means what drizzle's migrator records: it inserts a row into
 * drizzle.__drizzle_migrations with the sha256 hex of the migration's SQL
 * text as `hash` and the journal entry's `when` as `created_at`. The guard
 * asks for a row with both. A rollback to an older image still finds its own
 * newest row, because applying newer migrations only adds rows.
 *
 * Three outcomes. Applied: one line saying so, then continue, so the deploy
 * output shows the check ran. Missing: one plain line and exit 1, so
 * /health never answers and the deploy's health wait fails and rolls back.
 * The check itself failing (database unreachable, no permission, no drizzle
 * schema): a warning and continue, so a database blip at boot does not turn
 * into a crash loop, and the boot is what it was before the guard existed.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";

export interface ExpectedMigration {
  tag: string;
  /** sha256 hex of the migration's SQL file, as drizzle's migrator records it. */
  hash: string;
  /** The journal entry's `when`, which drizzle records as `created_at`. */
  createdAt: number;
}

/** The newest migration in a drizzle migrations folder, read the way
 * drizzle-orm's `readMigrationFiles` reads it. Build time only. */
export function latestMigrationIn(folder: string): ExpectedMigration {
  const journal = JSON.parse(readFileSync(path.join(folder, "meta", "_journal.json"), "utf8")) as {
    entries: { tag: string; when: number }[];
  };
  const last = journal.entries[journal.entries.length - 1];
  if (!last) throw new Error(`no migrations in the journal at ${folder}`);
  const query = readFileSync(path.join(folder, `${last.tag}.sql`)).toString();
  return {
    tag: last.tag,
    hash: createHash("sha256").update(query).digest("hex"),
    createdAt: last.when,
  };
}

/** The value the build embedded, or null when there is none or it is not
 * the expected shape. */
export function embeddedMigration(raw: string | undefined): ExpectedMigration | null {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw) as Partial<ExpectedMigration>;
    if (
      typeof value.tag === "string" &&
      typeof value.hash === "string" &&
      typeof value.createdAt === "number"
    ) {
      return { tag: value.tag, hash: value.hash, createdAt: value.createdAt };
    }
  } catch {
    // fall through
  }
  return null;
}

export function missingMigrationLine(tag: string): string {
  return `[db] migration ${tag} is not applied to this database; apply it before starting this image`;
}

export interface GuardOptions {
  db: Database;
  expected: ExpectedMigration | null;
  /** Only production runs the check: local dev often points at a stale
   * database branch, and refusing to start there helps nobody. */
  production: boolean;
  info?: (line: string) => void;
  log?: (line: string) => void;
  warn?: (line: string) => void;
  exit?: (code: number) => void;
}

export async function guardMigrations({
  db,
  expected,
  production,
  info = console.log,
  log = console.error,
  warn = console.warn,
  exit = process.exit,
}: GuardOptions): Promise<void> {
  if (!production) return;
  if (!expected) {
    warn("[db] this build embedded no expected migration; skipping the migration check");
    return;
  }
  let rows: unknown[];
  try {
    rows = await db.execute(sql`
      SELECT 1 AS applied FROM drizzle.__drizzle_migrations
      WHERE hash = ${expected.hash} AND created_at = ${expected.createdAt}
      LIMIT 1
    `);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    warn(`[db] could not check whether migration ${expected.tag} is applied; starting anyway: ${reason}`);
    return;
  }
  if (rows.length > 0) {
    info(`[db] migration ${expected.tag} is applied`);
    return;
  }
  log(missingMigrationLine(expected.tag));
  exit(1);
}
