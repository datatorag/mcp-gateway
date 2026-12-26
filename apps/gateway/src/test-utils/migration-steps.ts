import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Database } from "@datatorag-mcp/db";
import { testDbUrl } from "./db";
import { drizzleDir } from "./previous-image";

export type PgError = { code?: string; constraint_name?: string; cause?: PgError };

/** The Postgres error a rejected statement carried, wherever the driver or
 * the query builder put it. */
export async function pgErrorOf(statement: Promise<unknown>): Promise<PgError> {
  try {
    await statement;
  } catch (err) {
    const error = err as PgError;
    return error.code ? error : (error.cause ?? error);
  }
  throw new Error("the statement succeeded; a Postgres error was expected");
}

export type DatabaseBefore = {
  db: Database;
  /** Applies the migration, and nothing after it. */
  applyIt: () => Promise<void>;
  /** The error applying it gives, and how long that took, while a second
   * connection has run `statement` in a transaction it keeps open. */
  applyWhileOpen: (statement: string) => Promise<{ error: PgError; elapsed: number }>;
  /** The timeouts in force at the end of the migration's own transaction,
   * which is rolled back, and in the next one. */
  timeoutsItSets: () => Promise<{ inside: unknown; after: unknown }>;
  close: () => Promise<void>;
};

const readTimeouts = sql`
  SELECT current_setting('lock_timeout') AS lock,
         current_setting('statement_timeout') AS statement,
         current_setting('idle_in_transaction_session_timeout') AS idle
`;

/**
 * A second database that stops at the migration before `tag`, so a test can
 * apply that one alone, over rows written before it. Only after `getTestDb`.
 */
export async function databaseBefore(tag: string): Promise<DatabaseBefore> {
  const journal = JSON.parse(readFileSync(path.join(drizzleDir, "meta/_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  const at = journal.entries.findIndex((e) => e.tag === tag);
  if (at < 1) throw new Error(`${tag} is not in the journal after another migration`);
  const folderWith = (count: number) => {
    const folder = mkdtempSync(path.join(tmpdir(), "migrations-"));
    const entries = journal.entries.slice(0, count);
    mkdirSync(path.join(folder, "meta"));
    writeFileSync(path.join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
    for (const entry of entries) {
      copyFileSync(path.join(drizzleDir, `${entry.tag}.sql`), path.join(folder, `${entry.tag}.sql`));
    }
    return folder;
  };
  const folderBefore = folderWith(at);
  const folderThrough = folderWith(at + 1);

  // Built the way the test database is (see postgres-setup.ts for the leads
  // table), and named after it: one container serves every file, and in
  // watch mode it serves one file more than once.
  const name = `${new URL(testDbUrl()).pathname.slice(1)}_before`;
  const admin = postgres(testDbUrl(), { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(testDbUrl());
  url.pathname = `/${name}`;
  const client = postgres(url.toString(), { onnotice: () => {} });
  const db = drizzle(client) as Database;
  await client.unsafe(readFileSync(path.join(drizzleDir, "0004_leads.sql"), "utf8"));
  await migrate(db, { migrationsFolder: folderBefore });

  const applyIt = () => migrate(db, { migrationsFolder: folderThrough });

  async function applyWhileOpen(statement: string) {
    const holder = postgres(url.toString(), { max: 1, onnotice: () => {} });
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let holding!: () => void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    const open = holder.begin(async (tx) => {
      await tx.unsafe(statement);
      holding();
      await released;
    });
    // A migration that waited without a limit would never end; the holder
    // lets go on its own so the caller's assertions can fail.
    const giveUp = setTimeout(release, 20_000);
    try {
      await Promise.race([held, open]);
      const started = Date.now();
      const error = await pgErrorOf(applyIt());
      return { error, elapsed: Date.now() - started };
    } finally {
      clearTimeout(giveUp);
      release();
      await open;
      await holder.end();
    }
  }

  async function timeoutsItSets() {
    // The file's statements, split the way the migrator splits them.
    const statements = readFileSync(path.join(drizzleDir, `${tag}.sql`), "utf8").split("--> statement-breakpoint");
    const rolledBack = new Error("rolled back on purpose");
    let inside: unknown;
    await db
      .transaction(async (tx) => {
        for (const statement of statements) await tx.execute(sql.raw(statement));
        [inside] = await tx.execute(readTimeouts);
        throw rolledBack;
      })
      .catch((err: unknown) => {
        if (err !== rolledBack) throw err;
      });
    const [after] = await db.transaction((tx) => tx.execute(readTimeouts));
    return { inside, after };
  }

  return {
    db,
    applyIt,
    applyWhileOpen,
    timeoutsItSets,
    close: async () => {
      await client.end();
      for (const folder of [folderBefore, folderThrough]) rmSync(folder, { recursive: true, force: true });
    },
  };
}
