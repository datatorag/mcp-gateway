/**
 * "Ask me first" on a real Postgres: off for everybody until they turn it on,
 * who may turn it on, and that a plan that ends leaves it on.
 *
 * Gated on a Docker daemon the way the other db suites are.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
  // Every file that names the column or its writer, however it is written. A
  // page's route that a signed-in person uses is added here; a tool never is.
  const MAY_NAME = ["apps/gateway/src/gateway/ask-first-setting.ts", "apps/gateway/src/gateway/billing/plans.ts", "packages/db/src/schema/users.ts"];

  it("is nobody but the files named here, so no tool can turn it off", () => {
    const root = join(__dirname, "../../../..");
    const sources = [
      "apps/gateway/server.ts",
      ...["apps", "packages", "plugins"].flatMap((group) =>
        readdirSync(join(root, group)).flatMap((name) => {
          const src = join(root, group, name, "src");
          return existsSync(src) ? readdirSync(src, { recursive: true, encoding: "utf8" }).map((file) => join(group, name, "src", file)) : [];
        })
      ),
    ].filter((file) => /\.(ts|tsx|mts)$/.test(file) && !/\.test\.tsx?$/.test(file));
    expect(sources.length).toBeGreaterThan(500);
    expect(sources.filter((file) => /\b(askFirst|ask_first|setAskFirst)\b/.test(readFileSync(join(root, file), "utf8"))).sort()).toEqual(MAY_NAME);
  });
});
