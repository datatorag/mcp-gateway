/**
 * The migration that adds `users.ask_first` and `users.content_check`, on a
 * real Postgres: both are off for everybody who is there, what does not name
 * them still works, and it gives up within seconds while anybody is reading
 * `users`.
 *
 * Gated on a Docker daemon the way the other db suites are.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { getTestDb, isDockerAvailable, stopTestDb } from "../test-utils/db";
import { databaseBefore, type DatabaseBefore } from "../test-utils/migration-steps";

const LOCK_NOT_AVAILABLE = "55P03";

describe.skipIf(!isDockerAvailable())("the migration that adds ask_first and content_check", () => {
  let stopped: DatabaseBefore;

  beforeAll(async () => {
    await getTestDb();
    stopped = await databaseBefore("0043_ask_first_and_content_check");
  }, 120_000);

  afterAll(async () => {
    await stopped?.close();
    await stopTestDb();
  });

  // As the version before it writes one: the new columns are not named.
  const person = async (plan: string) => {
    const id = randomUUID();
    await stopped.db.execute(sql`
      INSERT INTO users (id, email, email_verified, plan) VALUES (${id}, ${`${id}@example.test`}, true, ${plan})
    `);
    return id;
  };
  const people = async () => [...(await stopped.db.execute(sql`SELECT * FROM users ORDER BY id`))];

  it("sets its three timeouts for its own transaction", async () => {
    expect(await stopped.timeoutsItSets()).toEqual({
      inside: { lock: "3s", statement: "30s", idle: "10s" },
      after: { lock: "0", statement: "0", idle: "0" },
    });
  });

  it("gives up while a read of users is open, then has both off for everybody", async () => {
    await person("free");
    await person("pro");
    const before = await people();

    const { error, elapsed } = await stopped.applyWhileOpen("SELECT 1 FROM users");
    expect(error.code).toBe(LOCK_NOT_AVAILABLE);
    expect(elapsed).toBeLessThan(10_000);
    expect(await people()).toEqual(before);

    await stopped.applyIt();
    expect(await people()).toEqual(before.map((row) => ({ ...row, ask_first: "off", content_check: "off" })));
  }, 60_000);

  it("leaves the version before it able to add a person", async () => {
    const id = await person("free");
    expect((await people()).find((row) => row.id === id)).toMatchObject({ plan: "free", ask_first: "off", content_check: "off" });
  });
});
