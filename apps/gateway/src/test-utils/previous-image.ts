import { readFileSync } from "node:fs";
import path from "node:path";
import { sql, type SQL } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";

/** The migrations folder, as the test database's migrator reads it. */
export const drizzleDir = path.resolve(__dirname, "../../../../packages/db/drizzle");

/**
 * The columns a table had in the schema an image was built from. `snapshot`
 * is the drizzle snapshot of that image's newest migration, by its number
 * ("0037").
 */
export function columnsInSnapshot(snapshot: string, table: string): string[] {
  const parsed = JSON.parse(
    readFileSync(path.join(drizzleDir, "meta", `${snapshot}_snapshot.json`), "utf8")
  ) as { tables: Record<string, { columns: Record<string, unknown> }> };
  return Object.keys(parsed.tables[`public.${table}`].columns);
}

/**
 * An INSERT shaped the way an image's drizzle writes one: every column in
 * `columns`, DEFAULT for those not given. `tail` is what follows VALUES,
 * such as ON CONFLICT DO NOTHING.
 */
export async function insertWithColumns(
  db: Database,
  table: string,
  columns: string[],
  values: Record<string, unknown>,
  tail: SQL = sql``
): Promise<void> {
  for (const name of Object.keys(values)) {
    if (!columns.includes(name)) throw new Error(`${table}.${name} is not a column of that image's schema`);
  }
  const list = sql.raw(columns.map((c) => `"${c}"`).join(", "));
  const row = sql.join(
    columns.map((c) => (c in values ? sql`${values[c]}` : sql.raw("DEFAULT"))),
    sql`, `
  );
  await db.execute(sql`INSERT INTO ${sql.raw(`"${table}"`)} (${list}) VALUES (${row}) ${tail}`);
}
