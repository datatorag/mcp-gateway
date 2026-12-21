import { and, eq, sql } from "drizzle-orm";
import { organizations, type Database } from "@datatorag-mcp/db";
import { envValue } from "@datatorag-mcp/config";
import { safeStringEqual } from "@datatorag-mcp/auth";
import { ORGANIZATION_CODE_PATTERN } from "./organization-code";

/**
 * The gate on organization addresses.
 *
 * `ORGANIZATION_ADDRESSES` lists the organization codes whose addresses are
 * open, and it is empty unless a person sets it. This module is its only
 * reader (a test reads the gateway's source and fails on any other), so
 * "is this organization open" has one answer:
 *
 *   - `organizationAddressesOpen()`: is any code listed at all;
 *   - `isListed(code)`: is this code listed;
 *   - `openOrganization(db, codeOrId)`: the organization's row, only when it
 *     exists, is not deleted, and its code is listed.
 *
 * An organization that is not listed is closed, and a closed one cannot be
 * told from one that does not exist: every answer here for it is the answer
 * an invented code gets.
 *
 * A code is an address nobody can guess, so it is treated as one: nothing
 * here prints a code, and the one line for the log carries counts only.
 */

type Listed = { raw: string; codes: readonly string[]; dropped: number };

let listed: Listed | undefined;

/**
 * The list as configured, parsed once per value. Entries are separated by
 * commas and trimmed; a blank entry is nothing, and a repeated code counts
 * once. An entry that is not shaped like a code is dropped and counted, never
 * repaired (an uppercase code is not lowercased) and never an error: a bad
 * entry must not stop the gateway or open anything.
 */
function listedCodes(): Listed {
  const raw = envValue("ORGANIZATION_ADDRESSES");
  if (listed?.raw === raw) return listed;
  const codes = new Set<string>();
  let dropped = 0;
  for (const entry of raw.split(",")) {
    const candidate = entry.trim();
    if (candidate === "") continue;
    if (ORGANIZATION_CODE_PATTERN.test(candidate)) codes.add(candidate);
    else dropped++;
  }
  listed = { raw, codes: [...codes], dropped };
  return listed;
}

/** Whether any organization address is open. False means no organization
 * route should exist at all. */
export function organizationAddressesOpen(): boolean {
  return listedCodes().codes.length > 0;
}

/**
 * Whether `code` is on the list. It is compared with every listed code in
 * constant time and with no early exit, so how long the answer takes says
 * nothing about which code matched or how nearly one did.
 */
export function isListed(code: string): boolean {
  if (typeof code !== "string") return false;
  let found = false;
  for (const open of listedCodes().codes) {
    if (safeStringEqual(open, code)) found = true;
  }
  return found;
}

/** The line for the log at start: how many codes are listed and how many
 * entries were dropped. Counts only, never a code or an entry. */
export function organizationAddressesLogLine(): string {
  const { codes, dropped } = listedCodes();
  return `[org-gate] ORGANIZATION_ADDRESSES: ${codes.length} valid, ${dropped} dropped`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * True for a row whose `deleted_at` is null. The column is read through the
 * row's JSON form, where a column the table does not have is absent and so
 * null: the condition holds on a database without the column, where no row
 * can be deleted, and is the plain check on one that has it.
 *
 * The key is the column's database name, written here because the schema
 * does not declare the column. Once it does, this is replaced by
 * `isNull(organizations.deletedAt)`; until then a test holds any such column
 * in the schema to this name, because under another name this condition
 * would be true for every row.
 */
const notDeleted = sql`(to_jsonb(${organizations}) ->> 'deleted_at') is null`;

/**
 * The organization with this code or this id, if it is open: the row exists,
 * is not deleted, and its code is listed. Otherwise null, and null is all a
 * caller learns: not listed, deleted, never existed, and not a code or an id
 * at all are one answer.
 *
 * The work is the same too, between the cases that must not be told apart.
 * With nothing listed, nothing is read. By code, an unlisted code is refused
 * before any read, whether or not a row has it, and a listed one is read
 * once, whether or not a row has it. By id, the row is read once and then
 * its code is checked.
 */
export async function openOrganization(
  db: Database,
  codeOrId: string
): Promise<typeof organizations.$inferSelect | null> {
  if (typeof codeOrId !== "string" || !organizationAddressesOpen()) return null;
  let named;
  if (ORGANIZATION_CODE_PATTERN.test(codeOrId)) {
    if (!isListed(codeOrId)) return null;
    named = eq(organizations.slug, codeOrId);
  } else if (UUID.test(codeOrId)) {
    named = eq(organizations.id, codeOrId);
  } else {
    return null;
  }
  const [row] = await db.select().from(organizations).where(and(named, notDeleted)).limit(1);
  return row && isListed(row.slug) ? row : null;
}
