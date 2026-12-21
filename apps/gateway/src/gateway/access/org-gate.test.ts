/**
 * The gate's list: closed by default, parsed without ever failing, and read
 * by one module. The real config package is used, so the default asserted
 * here is the schema's own. `openOrganization` against a database is in
 * `org-gate.db.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getTableColumns } from "drizzle-orm";
import { pgTable, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations, type Database } from "@datatorag-mcp/db";
import { envSchema } from "@datatorag-mcp/config";
import { ORGANIZATION_CODE_ALPHABET } from "./organization-code";
import { isListed, openOrganization, organizationAddressesLogLine, organizationAddressesOpen } from "./org-gate";
import { applicationSources } from "../../test-utils/source-scan";

const KEY = "ORGANIZATION_ADDRESSES";
const CODE_A = ORGANIZATION_CODE_ALPHABET.slice(0, 12);
const CODE_B = ORGANIZATION_CODE_ALPHABET.slice(12, 24);
const CODE_C = [...ORGANIZATION_CODE_ALPHABET].reverse().join("").slice(0, 12);

/** A database that fails the test if anything touches it. */
const untouchable = new Proxy({} as Database, {
  get(_target, property) {
    throw new Error(`the database was touched (${String(property)})`);
  },
});

let before: string | undefined;
beforeEach(() => {
  before = process.env[KEY];
  delete process.env[KEY];
});
afterEach(() => {
  if (before === undefined) delete process.env[KEY];
  else process.env[KEY] = before;
});

const counts = () => organizationAddressesLogLine();

describe("the default", () => {
  it("is an empty list in the schema", () => {
    expect(envSchema.shape.ORGANIZATION_ADDRESSES.parse(undefined)).toBe("");
  });

  it("is closed: nothing open, nothing listed, and no organization opened or read", async () => {
    expect(organizationAddressesOpen()).toBe(false);
    expect(isListed(CODE_A)).toBe(false);
    expect(await openOrganization(untouchable, CODE_A)).toBeNull();
    expect(await openOrganization(untouchable, "00000000-0000-4000-8000-000000000000")).toBeNull();
    expect(counts()).toBe("[org-gate] ORGANIZATION_ADDRESSES: 0 valid, 0 dropped");
  });

  it.each([[""], [" "], [","], [" , ,\n"]])("is closed for the blank value %j, with nothing dropped", (value) => {
    process.env[KEY] = value;
    expect(organizationAddressesOpen()).toBe(false);
    expect(counts()).toBe("[org-gate] ORGANIZATION_ADDRESSES: 0 valid, 0 dropped");
  });
});

describe("a list", () => {
  it("opens the codes it names and no other", () => {
    process.env[KEY] = `${CODE_A},${CODE_B}`;
    expect(organizationAddressesOpen()).toBe(true);
    expect(isListed(CODE_A)).toBe(true);
    expect(isListed(CODE_B)).toBe(true);
    expect(isListed(CODE_C)).toBe(false);
    expect(counts()).toBe("[org-gate] ORGANIZATION_ADDRESSES: 2 valid, 0 dropped");
  });

  it("takes whitespace around an entry, blank entries, and a repeated code", () => {
    process.env[KEY] = ` ${CODE_A} ,\t${CODE_B}\n,, ${CODE_A},${CODE_A} ,`;
    expect(isListed(CODE_A)).toBe(true);
    expect(isListed(CODE_B)).toBe(true);
    expect(counts()).toBe("[org-gate] ORGANIZATION_ADDRESSES: 2 valid, 0 dropped");
  });

  it("follows the value when it changes", () => {
    process.env[KEY] = CODE_A;
    expect(isListed(CODE_A)).toBe(true);
    process.env[KEY] = CODE_B;
    expect(isListed(CODE_A)).toBe(false);
    expect(isListed(CODE_B)).toBe(true);
    delete process.env[KEY];
    expect(organizationAddressesOpen()).toBe(false);
  });

  it.each([
    ["a near miss of a listed code", CODE_A.slice(0, 11) + CODE_B[0]],
    ["a listed code with a trailing newline", `${CODE_A}\n`],
    ["a listed code in uppercase", CODE_A.toUpperCase()],
    ["a listed code with a space", ` ${CODE_A}`],
    ["two listed codes joined", `${CODE_A},${CODE_B}`],
    ["a prefix of a listed code", CODE_A.slice(0, 6)],
    ["nothing", ""],
  ])("does not list %s", (_name, candidate) => {
    process.env[KEY] = `${CODE_A},${CODE_B}`;
    expect(isListed(candidate)).toBe(false);
  });

  it("does not list a value that is not a string", () => {
    process.env[KEY] = CODE_A;
    for (const candidate of [undefined, null, 12, [CODE_A], { code: CODE_A }]) {
      expect(isListed(candidate as unknown as string)).toBe(false);
    }
  });
});

describe("a malformed entry", () => {
  const MALFORMED = [
    ["11 characters", CODE_B.slice(0, 11)],
    ["13 characters", `${CODE_B}b`],
    ["uppercase", CODE_B.toUpperCase()],
    ["a vowel", `a${CODE_B.slice(1)}`],
    ["a digit outside the alphabet", `0${CODE_B.slice(1)}`],
    ["a space inside", `${CODE_B.slice(0, 6)} ${CODE_B.slice(6)}`],
    ["two codes with another separator", `${CODE_B};${CODE_C}`],
    ["an address in place of a code", `/o/${CODE_B}/mcp`],
    ["a wildcard", "*"],
    ["a word", "all"],
    ["a quoted code", `"${CODE_B}"`],
  ] as const;

  it.each(MALFORMED)("is dropped and counted, and opens nothing (%s)", (_name, entry) => {
    process.env[KEY] = `${CODE_A},${entry}`;
    expect(() => organizationAddressesOpen()).not.toThrow();
    expect(isListed(CODE_A)).toBe(true);
    expect(isListed(entry)).toBe(false);
    expect(isListed(CODE_B)).toBe(false);
    expect(counts()).toBe("[org-gate] ORGANIZATION_ADDRESSES: 1 valid, 1 dropped");
  });

  it("alone leaves the gate closed", () => {
    process.env[KEY] = MALFORMED.map(([, entry]) => entry).join(",");
    expect(organizationAddressesOpen()).toBe(false);
    expect(counts()).toBe(`[org-gate] ORGANIZATION_ADDRESSES: 0 valid, ${MALFORMED.length} dropped`);
  });

  it("never makes the config invalid: the schema takes any string", () => {
    for (const [, entry] of MALFORMED) {
      expect(envSchema.shape.ORGANIZATION_ADDRESSES.safeParse(entry).success).toBe(true);
    }
    expect(envSchema.shape.ORGANIZATION_ADDRESSES.safeParse("x".repeat(100_000)).success).toBe(true);
  });
});

describe("the line for the log", () => {
  it("carries counts and never a code or an entry", () => {
    const dropped = `${CODE_C.slice(0, 11)}A`;
    process.env[KEY] = `${CODE_A},${CODE_B},${dropped},also-dropped`;
    const line = counts();
    expect(line).toBe("[org-gate] ORGANIZATION_ADDRESSES: 2 valid, 2 dropped");
    for (const secret of [CODE_A, CODE_B, dropped, "also-dropped"]) expect(line).not.toContain(secret);
  });
});

describe("openOrganization, before any read", () => {
  it.each([
    ["a code that is not listed", CODE_C],
    ["text that is neither a code nor an id", "household-a"],
    ["a listed code in uppercase", CODE_A.toUpperCase()],
    ["a listed code with a newline", `${CODE_A}\n`],
    ["an id with something after it", "00000000-0000-4000-8000-000000000000' or '1'='1"],
    ["an id with a newline after it", "00000000-0000-4000-8000-000000000000\n"],
    ["an id with a character in place of a hyphen", "00000000x0000-4000-8000-000000000000"],
    ["nothing", ""],
  ])("answers null for %s without touching the database", async (_name, value) => {
    process.env[KEY] = `${CODE_A},${CODE_B}`;
    expect(await openOrganization(untouchable, value)).toBeNull();
  });

  it("answers null for a value that is not a string", async () => {
    process.env[KEY] = CODE_A;
    for (const value of [undefined, null, 12, { id: CODE_A }]) {
      expect(await openOrganization(untouchable, value as unknown as string)).toBeNull();
    }
  });
});

/**
 * The gate filters deleted rows by the database column name `deleted_at`,
 * read from the row's JSON form, where a name the table does not have is
 * null and so passes every row. A schema column that marks deletion under
 * any other name would therefore switch the filter off without an error.
 */
describe("the column the gate reads for a deleted organization", () => {
  const DELETION_WORDS = /delet|tombston|remov|archiv/i;

  /** The database names of a table's columns that mark a row as deleted, by
   * the column's name in the schema or in the database. */
  function deletionColumns(table: Parameters<typeof getTableColumns>[0]): string[] {
    return Object.entries(getTableColumns(table))
      .filter(([key, column]) => DELETION_WORDS.test(key) || DELETION_WORDS.test(column.name))
      .map(([, column]) => column.name);
  }

  /** No such column, or exactly the one the gate reads. */
  const namedAsTheGateReads = (names: string[]) => names.length === 0 || (names.length === 1 && names[0] === "deleted_at");

  it("is the only deletion column the organizations schema declares, if it declares one", () => {
    expect(namedAsTheGateReads(deletionColumns(organizations)), deletionColumns(organizations).join(", ")).toBe(true);
  });

  it("is checked by a rule that passes the name the gate reads and fails any other", () => {
    const id = () => uuid("id").primaryKey();
    expect(deletionColumns(pgTable("planted", { id: id() }))).toEqual([]);
    expect(namedAsTheGateReads(deletionColumns(pgTable("planted", { id: id(), deletedAt: timestamp("deleted_at") })))).toBe(true);
    expect(namedAsTheGateReads(deletionColumns(pgTable("planted", { id: id(), deletedAt: timestamp("deleted_on") })))).toBe(false);
    expect(namedAsTheGateReads(deletionColumns(pgTable("planted", { id: id(), deletedAt: timestamp("deletedAt") })))).toBe(false);
    expect(namedAsTheGateReads(deletionColumns(pgTable("planted", { id: id(), removedAt: timestamp("removed_at") })))).toBe(false);
    expect(namedAsTheGateReads(deletionColumns(pgTable("planted", { id: id(), tombstone: timestamp("tombstoned_at") })))).toBe(false);
    expect(namedAsTheGateReads(deletionColumns(pgTable("planted", { id: id(), deletedAt: timestamp("deleted_at"), archivedAt: timestamp("archived_at") })))).toBe(false);
  });
});

describe("one module reads the list", () => {
  const GATE = "src/gateway/access/org-gate.ts";

  it("no other file of the gateway names the config value", () => {
    const sources = applicationSources();
    const naming = sources.filter((source) => source.text.includes(KEY)).map((source) => source.file);
    expect(naming).toEqual([GATE]);
  });
});
