import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb, testDbUrl } from "./db";
import { databaseUrl, TEMPLATE_DATABASE } from "./postgres-setup";

describe.skipIf(!isDockerAvailable())("a test file's database", () => {
  // The first ask waits for the server to start, which a hook has time for.
  beforeAll(async () => {
    await getTestDb();
  });
  afterAll(async () => {
    await stopTestDb();
  });

  const nameIn = (url: string) => new URL(url).pathname.slice(1);

  /** Whether the server behind `url` has a database called `name`, and
   * whether it lets anybody connect. Asked over its maintenance database. */
  async function lookUp(url: string, name: string): Promise<Array<{ datallowconn: boolean }>> {
    const sql = postgres(databaseUrl(url, "postgres"), { max: 1 });
    try {
      return [...(await sql<Array<{ datallowconn: boolean }>>`select datallowconn from pg_database where datname = ${name}`)];
    } finally {
      await sql.end();
    }
  }

  it("is an empty migrated copy, the same one until it is stopped, then dropped even while something is still connected", async () => {
    const db = await getTestDb();
    expect(await getTestDb()).toBe(db);
    const firstUrl = testDbUrl();
    expect(await db.select().from(users)).toEqual([]);
    await insertTestUser(db);
    expect(await db.select().from(users)).toHaveLength(1);
    expect(await lookUp(firstUrl, nameIn(firstUrl))).toHaveLength(1);

    // A client the suite forgot to close.
    const forgotten = postgres(firstUrl, { max: 1 });
    await forgotten`select 1`;
    await stopTestDb();
    expect(() => testDbUrl()).toThrow(/getTestDb has not/);
    expect(await lookUp(firstUrl, nameIn(firstUrl))).toEqual([]);
    await forgotten.end();

    // Asked again, the file gets a new one with nothing in it.
    const second = await getTestDb();
    expect(nameIn(testDbUrl())).not.toBe(nameIn(firstUrl));
    expect(await second.select().from(users)).toEqual([]);
  });

  it("comes from a template nobody can connect to, so a copy can always be made", async () => {
    expect(await lookUp(testDbUrl(), TEMPLATE_DATABASE)).toEqual([{ datallowconn: false }]);
  });
});
