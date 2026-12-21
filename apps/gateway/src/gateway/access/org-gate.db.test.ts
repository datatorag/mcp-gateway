/**
 * `openOrganization` on a real Postgres: the row for an open organization,
 * and null for every closed one.
 *
 * Organizations are inserted directly, each with a generated code as its
 * slug. The last block adds the `deleted_at` column to this test's own
 * database when the migrations have not created it, so the deleted case
 * runs against the column whichever way it got there.
 *
 * Gated on a Docker daemon the way the other db suites are.
 */

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { organizations, type Database } from "@datatorag-mcp/db";
import { getTestDb, isDockerAvailable, stopTestDb } from "../../test-utils/db";
import { generateOrganizationCode } from "./organization-code";
import { openOrganization } from "./org-gate";

const KEY = "ORGANIZATION_ADDRESSES";

describe.skipIf(!isDockerAvailable())("openOrganization", () => {
  let db: Database;
  /** How many reads the gate made through `counted`. */
  let reads = 0;
  let counted: Database;
  let before: string | undefined;

  async function seed(name: string, slug = generateOrganizationCode()) {
    const id = randomUUID();
    await db.insert(organizations).values({ id, kind: "household", name, slug });
    return { id, code: slug };
  }

  beforeAll(async () => {
    db = await getTestDb();
    counted = new Proxy(db, {
      get(target, property) {
        if (property === "select") reads++;
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  beforeEach(() => {
    before = process.env[KEY];
    delete process.env[KEY];
    reads = 0;
  });
  afterEach(() => {
    if (before === undefined) delete process.env[KEY];
    else process.env[KEY] = before;
  });

  it("returns the row of a listed organization, by its code and by its id", async () => {
    const a = await seed("Household A");
    process.env[KEY] = a.code;
    const byCode = await openOrganization(db, a.code);
    expect(byCode).toMatchObject({ id: a.id, kind: "household", name: "Household A", slug: a.code });
    expect(await openOrganization(db, a.id)).toEqual(byCode);
    expect(await openOrganization(db, a.id.toUpperCase())).toEqual(byCode);
  });

  it("returns null for every organization while the list is empty, and reads nothing", async () => {
    const a = await seed("Household A");
    expect(await openOrganization(counted, a.code)).toBeNull();
    expect(await openOrganization(counted, a.id)).toBeNull();
    expect(reads).toBe(0);
  });

  it("returns null for an organization that is not listed while another is", async () => {
    const a = await seed("Household A");
    const b = await seed("Household B");
    process.env[KEY] = a.code;
    expect(await openOrganization(db, b.code)).toBeNull();
    expect(await openOrganization(db, b.id)).toBeNull();
    expect(await openOrganization(db, a.code)).not.toBeNull();
  });

  it("returns null for a listed code no organization has, and for an id no organization has", async () => {
    const a = await seed("Household A");
    const invented = generateOrganizationCode();
    process.env[KEY] = `${a.code},${invented}`;
    expect(await openOrganization(db, invented)).toBeNull();
    expect(await openOrganization(db, randomUUID())).toBeNull();
  });

  it("returns null by id for an organization whose slug is not a code, which no list can name", async () => {
    const legacy = await seed("Company A", `fixture-${randomUUID()}`);
    const a = await seed("Household A");
    process.env[KEY] = `${a.code},${legacy.code}`;
    expect(await openOrganization(db, legacy.id)).toBeNull();
    expect(await openOrganization(db, legacy.code)).toBeNull();
  });

  it("does the same work for a closed organization as for one that does not exist", async () => {
    const open = await seed("Household A");
    const closed = await seed("Household B");
    process.env[KEY] = open.code;

    /** The reads one call makes. */
    const readsOf = async (codeOrId: string) => {
      reads = 0;
      expect(await openOrganization(counted, codeOrId)).toBeNull();
      return reads;
    };

    // By code: refused before any read, whether or not a row has the code.
    expect(await readsOf(closed.code)).toBe(0);
    expect(await readsOf(generateOrganizationCode())).toBe(0);
    // By id: one read, whether or not a row has the id.
    expect(await readsOf(closed.id)).toBe(1);
    expect(await readsOf(randomUUID())).toBe(1);
  });

  describe("a deleted organization", () => {
    beforeAll(async () => {
      await db.execute(sql`alter table organizations add column if not exists deleted_at timestamptz`);
    });

    it("is null by its code and by its id while its code is listed, and opens again when the mark is cleared", async () => {
      const a = await seed("Household C");
      process.env[KEY] = a.code;
      expect(await openOrganization(db, a.code)).not.toBeNull();

      await db.execute(sql`update organizations set deleted_at = now() where id = ${a.id}`);
      expect(await openOrganization(db, a.code)).toBeNull();
      expect(await openOrganization(db, a.id)).toBeNull();

      await db.execute(sql`update organizations set deleted_at = null where id = ${a.id}`);
      expect(await openOrganization(db, a.code)).toMatchObject({ id: a.id });
    });

    it("leaves every other organization open", async () => {
      const a = await seed("Household A");
      const b = await seed("Household B");
      process.env[KEY] = `${a.code},${b.code}`;
      await db.execute(sql`update organizations set deleted_at = now() where id = ${a.id}`);
      expect(await openOrganization(db, a.code)).toBeNull();
      expect(await openOrganization(db, b.code)).toMatchObject({ id: b.id });
      expect(await openOrganization(db, b.id)).toMatchObject({ id: b.id });
    });
  });
});
