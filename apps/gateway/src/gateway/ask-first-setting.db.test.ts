/**
 * "Ask me first" on a real Postgres: off for everybody until they turn it on,
 * who may turn it on, and that a plan that ends leaves it on.
 *
 * Gated on a Docker daemon the way the other db suites are.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users, type Database, type Plan } from "@datatorag-mcp/db";
import { getTestDb, isDockerAvailable, stopTestDb } from "../test-utils/db";
import { asksFirst, setAskFirst } from "./ask-first-setting";

describe.skipIf(!isDockerAvailable())("the Ask me first setting", () => {
  let db: Database;

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);
  afterAll(stopTestDb);

  const person = async (plan: Plan) => {
    const id = randomUUID();
    await db.insert(users).values({ id, email: `${id}@example.test`, plan });
    return id;
  };

  it("is off for a new user on any plan", async () => {
    expect(await asksFirst(db, await person("free"))).toBe(false);
    expect(await asksFirst(db, await person("pro"))).toBe(false);
  });

  it("is turned on and off by a user whose plan includes it", async () => {
    const id = await person("pro");
    expect(await setAskFirst(db, id, true)).toBe(true);
    expect(await asksFirst(db, id)).toBe(true);
    expect(await setAskFirst(db, id, false)).toBe(true);
    expect(await asksFirst(db, id)).toBe(false);
  });

  it.each<Plan>(["free", "payg", "plan-from-the-future" as Plan])("cannot be turned on from the plan %s", async (plan) => {
    const id = await person(plan);
    expect(await setAskFirst(db, id, true)).toBe(false);
    expect(await asksFirst(db, id)).toBe(false);
  });

  it("stays on when the plan ends, and once off needs the plan again", async () => {
    const id = await person("pro");
    await setAskFirst(db, id, true);
    await db.update(users).set({ plan: "free" }).where(eq(users.id, id));

    expect(await asksFirst(db, id)).toBe(true);
    // Asking for what is already so changes nothing and is not refused.
    expect(await setAskFirst(db, id, true)).toBe(true);
    expect(await setAskFirst(db, id, false)).toBe(true);
    expect(await setAskFirst(db, id, true)).toBe(false);
    expect(await asksFirst(db, id)).toBe(false);
  });

  it("changes one user and nobody else", async () => {
    const [id, other] = [await person("pro"), await person("pro")];
    await setAskFirst(db, id, true);
    expect(await asksFirst(db, other)).toBe(false);
  });

  it("asks on a value this build does not know, and not for a user who does not exist", async () => {
    const id = await person("pro");
    await db.execute(sql`UPDATE users SET ask_first = 'from-the-future' WHERE id = ${id}`);
    expect(await asksFirst(db, id)).toBe(true);
    expect(await asksFirst(db, randomUUID())).toBe(false);
  });
});

describe("who may write it", () => {
  // Files that may call the writer: a route a signed-in person's page uses.
  const MAY_WRITE: readonly string[] = [];

  it("is nobody but the files named here, so no tool can turn it off", () => {
    const src = join(__dirname, "..");
    const own = "gateway/ask-first-setting.ts";
    const writers = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.(ts|tsx|mts)$/.test(file) && !/\.test\.tsx?$/.test(file) && file !== own)
      .filter((file) => /\bsetAskFirst\b|\baskFirst:\s*["'`]|\bask_first\s*=/.test(readFileSync(join(src, file), "utf8")));
    expect(writers.map((file) => relative(src, join(src, file)))).toEqual(MAY_WRITE);
  });
});
