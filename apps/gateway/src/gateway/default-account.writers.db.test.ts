/**
 * Every writer of `connected_accounts.is_default`, alone and in concurrent
 * pairs, leaves exactly one default account per login and service, and no
 * call fails.
 *
 * The writers: a connect (`upsertServiceAccount`, which marks a first
 * account default and then runs `ensureUsableDefault`), the set-default
 * request (`setDefaultAccount`), and a disconnect of one account
 * (`disconnectAccount`, which promotes another when the default goes). Each
 * takes one advisory lock for the login and service, and moves the flag by
 * clearing it before setting it. A disconnect of the whole service
 * (`disconnectService`) sets no flag: it removes every account, the
 * default among them, and is run here against a connect at the same time.
 *
 * The same harness runs twice on a real Postgres. First with the unique
 * index the migrations create, which allows one default row per login,
 * space, and service: the index is the migration's own, never made here.
 * Postgres checks a unique index row by row, so that run also proves no
 * writer holds two default rows for a moment, even inside one statement.
 * Then with the index dropped, which is a database before that migration,
 * so the writers are shown to keep one default without it. A writer that
 * lost a race would show as a rejected call or as a second default row.
 *
 * The rules a writer follows run last, without the index: one of them
 * starts from two default rows, a state the index does not let a test
 * plant.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { connectedAccounts, serviceConnections, type Database } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../test-utils/db";
import { seedConnection } from "../test-utils/seed-connection";

vi.mock("../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("./service-token", async (orig) => ({
  ...(await orig<typeof import("./service-token")>()),
  revokeUpstream: vi.fn(async () => true),
  attemptAtlassianRevokeUpstream: vi.fn(async () => "no_token"),
}));

const { disconnectAccount, disconnectService, ensureUsableDefault, promoteNextDefault, setDefaultAccount, upsertServiceAccount } =
  await import("./connected-accounts");
const { resolveServiceToken } = await import("./service-token");

const GWS = "google-workspace";
const FULL_GRANT = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/calendar",
  "https://www.googleapis.com/auth/documents",
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/presentations",
  "https://www.googleapis.com/auth/contacts",
  "https://www.googleapis.com/auth/tasks",
].join(" ");
const IDENTITY_ONLY = "openid https://www.googleapis.com/auth/userinfo.email";

const PLANS = [
  { plan: "a sequential scan", settings: ["enable_indexscan = off", "enable_indexonlyscan = off", "enable_bitmapscan = off"] },
  { plan: "an index scan", settings: ["enable_seqscan = off", "enable_bitmapscan = off"] },
] as const;

const connectTime = (n: number) => new Date(Date.UTC(2026, 0, 5, 9, n, 0));
const idRanked = (n: number) => `${String(n).padStart(8, "0")}-${randomUUID().slice(9)}`;

/** The index the migrations create: one default per login, space, and
 * service. NULLS NOT DISTINCT makes the personal space (a null
 * organization_id) one value. */
const ONE_DEFAULT_INDEX = "connected_accounts_one_default_uq";
const ONE_DEFAULT_INDEX_DEFINITION = `CREATE UNIQUE INDEX ${ONE_DEFAULT_INDEX} ON public.connected_accounts USING btree (user_id, organization_id, connector_type) NULLS NOT DISTINCT WHERE is_default`;

describe.skipIf(!isDockerAvailable())("the default account flag", () => {
  let db: Database;

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  const defaultsOf = async (userId: string) =>
    (
      await db
        .select({ email: connectedAccounts.accountEmail })
        .from(connectedAccounts)
        .where(and(eq(connectedAccounts.userId, userId), eq(connectedAccounts.connectorType, GWS), eq(connectedAccounts.isDefault, true)))
    ).map((r) => r.email);

  const accountsOf = async (userId: string) =>
    (
      await db
        .select({ email: connectedAccounts.accountEmail })
        .from(connectedAccounts)
        .where(and(eq(connectedAccounts.userId, userId), eq(connectedAccounts.connectorType, GWS)))
    ).map((r) => r.email);

  /** One connect callback. */
  const connect = (userId: string, email: string, scope: string = FULL_GRANT) =>
    upsertServiceAccount(db, userId, GWS, email, { access_token: `t-${email}`, refresh_token: "r", scope }, FULL_GRANT, new Date(Date.now() + 3600_000));

  /** A login with accounts a (the default), b, and c, connected in that order. */
  async function threeAccounts() {
    const userId = await insertTestUser(db);
    const [a, b, c] = await Promise.all(
      (["a", "b", "c"] as const).map((name, i) =>
        seedConnection(db, {
          userId,
          service: GWS,
          email: `${name}@example.test`,
          isDefault: name === "a",
          scopes: FULL_GRANT,
          connectedAt: connectTime(i + 1),
        })
      )
    );
    return { userId, a: a.accountId, b: b.accountId, c: c.accountId };
  }

  /** The calls, started together. The reasons of any that were rejected. */
  async function together(calls: Array<Promise<unknown>>): Promise<string[]> {
    return (await Promise.allSettled(calls)).flatMap((r) => (r.status === "rejected" ? [String(r.reason?.message ?? r.reason)] : []));
  }

  /** Runs `round` `rounds` times and collects what went wrong in any of them. */
  async function rounds(count: number, round: () => Promise<string[]>): Promise<string[]> {
    const wrong: string[] = [];
    for (let i = 0; i < count; i++) wrong.push(...(await round()));
    return wrong;
  }

  const oneDefaultAmong = async (userId: string, allowed: string[]): Promise<string[]> => {
    const defaults = await defaultsOf(userId);
    if (defaults.length !== 1) return [`${defaults.length} default rows`];
    return allowed.includes(defaults[0]) ? [] : [`the default is ${defaults[0]}`];
  };

  const indexDefinitions = async () =>
    (
      await db.execute(sql`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = ${ONE_DEFAULT_INDEX}`)
    ).map((r) => r.indexdef);

  // First in the file, while the index is still there.
  it("the migrations' index refuses a second default row written directly, so a second default below would be a rejected call", async () => {
    expect(await indexDefinitions()).toEqual([ONE_DEFAULT_INDEX_DEFINITION]);
    const userId = await insertTestUser(db);
    await seedConnection(db, { userId, service: GWS, email: "a@example.test", isDefault: true, scopes: FULL_GRANT });
    await expect(
      seedConnection(db, { userId, service: GWS, email: "b@example.test", isDefault: true, scopes: FULL_GRANT })
    ).rejects.toMatchObject({ code: "23505", constraint_name: ONE_DEFAULT_INDEX });
  });

  describe.each([
    { table: "with one default per login, space, and service enforced by the migrations' unique index", index: true },
    { table: "with that index dropped, as a database is before its migration", index: false },
  ])("$table", ({ index }) => {
    beforeAll(async () => {
      if (index) {
        // Not created here: it must be the one the migrations made.
        expect(await indexDefinitions()).toEqual([ONE_DEFAULT_INDEX_DEFINITION]);
        return;
      }
      await db.execute(sql.raw(`DROP INDEX ${ONE_DEFAULT_INDEX}`));
      expect(await indexDefinitions()).toEqual([]);
    });

    it("the writers, one after another, each leave one default", async () => {
      const { userId, a, b, c } = await threeAccounts();
      const steps: Array<[string, () => Promise<unknown>, string]> = [
        ["set-default to b", () => setDefaultAccount(db, userId, GWS, b), "b@example.test"],
        ["set-default to b again", () => setDefaultAccount(db, userId, GWS, b), "b@example.test"],
        ["set-default to c", () => setDefaultAccount(db, userId, GWS, c), "c@example.test"],
        ["set-default to an account that is gone", () => setDefaultAccount(db, userId, GWS, randomUUID()), "c@example.test"],
        ["a reconnect of a", () => connect(userId, "a@example.test"), "c@example.test"],
        ["a connect of d", () => connect(userId, "d@example.test"), "c@example.test"],
        ["a disconnect of the default, c", () => disconnectAccount(db, userId, c, "dashboard_button"), "a@example.test"],
        ["a disconnect of b, not the default", () => disconnectAccount(db, userId, b, "dashboard_button"), "a@example.test"],
        ["a disconnect of the default, a", () => disconnectAccount(db, userId, a, "dashboard_button"), "d@example.test"],
      ];
      for (const [step, write, expected] of steps) {
        await write();
        expect(await defaultsOf(userId), step).toEqual([expected]);
      }
    });

    it("a first connect is the default, and a reconnect with a full grant takes it from a default that grants nothing", async () => {
      const userId = await insertTestUser(db);
      await connect(userId, "identity@example.test", IDENTITY_ONLY);
      expect(await defaultsOf(userId)).toEqual(["identity@example.test"]);
      await connect(userId, "second@example.test", IDENTITY_ONLY);
      expect(await defaultsOf(userId)).toEqual(["identity@example.test"]);
      await connect(userId, "second@example.test", FULL_GRANT);
      expect(await defaultsOf(userId)).toEqual(["second@example.test"]);
      const resolved = await resolveServiceToken(db, userId, GWS);
      expect(resolved && "accountEmail" in resolved ? resolved.accountEmail : null).toBe("second@example.test");
    });

    it("two first connects at once end with one default, 20 times of 20", async () => {
      const wrong = await rounds(20, async () => {
        const userId = await insertTestUser(db);
        const rejected = await together([connect(userId, "one@example.test"), connect(userId, "two@example.test")]);
        const accounts = await accountsOf(userId);
        return [
          ...rejected,
          ...(accounts.length === 2 ? [] : [`${accounts.length} accounts`]),
          ...(await oneDefaultAmong(userId, ["one@example.test", "two@example.test"])),
        ];
      });
      expect(wrong).toEqual([]);
    });

    it("one account connected twice at once ends as one account, the default, 20 times of 20", async () => {
      const wrong = await rounds(20, async () => {
        const userId = await insertTestUser(db);
        const rejected = await together([connect(userId, "same@example.test"), connect(userId, "same@example.test")]);
        const accounts = await accountsOf(userId);
        return [...rejected, ...(accounts.length === 1 ? [] : [`${accounts.length} accounts`]), ...(await oneDefaultAmong(userId, ["same@example.test"]))];
      });
      expect(wrong).toEqual([]);
    });

    it("two set-default requests at once end with one default, 40 times of 40", async () => {
      const wrong = await rounds(40, async () => {
        const { userId, b, c } = await threeAccounts();
        const rejected = await together([setDefaultAccount(db, userId, GWS, b), setDefaultAccount(db, userId, GWS, c)]);
        return [...rejected, ...(await oneDefaultAmong(userId, ["b@example.test", "c@example.test"]))];
      });
      expect(wrong).toEqual([]);
    });

    it("a disconnect of the default and a set-default at once end with one default, 20 times of 20", async () => {
      const wrong = await rounds(20, async () => {
        const { userId, a, c } = await threeAccounts();
        const rejected = await together([disconnectAccount(db, userId, a, "dashboard_button"), setDefaultAccount(db, userId, GWS, c)]);
        return [...rejected, ...(await oneDefaultAmong(userId, ["b@example.test", "c@example.test"]))];
      });
      expect(wrong).toEqual([]);
    });

    it("a disconnect of the default and a set-default to that same account at once end with one default, 20 times of 20", async () => {
      const wrong = await rounds(20, async () => {
        const { userId, a, b } = await threeAccounts();
        await setDefaultAccount(db, userId, GWS, b);
        const rejected = await together([disconnectAccount(db, userId, a, "dashboard_button"), setDefaultAccount(db, userId, GWS, a)]);
        return [...rejected, ...(await oneDefaultAmong(userId, ["b@example.test", "c@example.test"]))];
      });
      expect(wrong).toEqual([]);
    });

    it("two disconnects at once, one of them the default, end with one default, 20 times of 20", async () => {
      const wrong = await rounds(20, async () => {
        const { userId, a, b } = await threeAccounts();
        const rejected = await together([disconnectAccount(db, userId, a, "dashboard_button"), disconnectAccount(db, userId, b, "dashboard_button")]);
        return [...rejected, ...(await oneDefaultAmong(userId, ["c@example.test"]))];
      });
      expect(wrong).toEqual([]);
    });

    it("a connect and a set-default at once end with one default, 20 times of 20", async () => {
      const wrong = await rounds(20, async () => {
        const { userId, b } = await threeAccounts();
        const rejected = await together([connect(userId, "d@example.test"), setDefaultAccount(db, userId, GWS, b)]);
        return [...rejected, ...(await oneDefaultAmong(userId, ["b@example.test"]))];
      });
      expect(wrong).toEqual([]);
    });

    it("a connect that moves the default off a grant of nothing and a set-default at once end with one default, 20 times of 20", async () => {
      const wrong = await rounds(20, async () => {
        const userId = await insertTestUser(db);
        await seedConnection(db, { userId, service: GWS, email: "identity@example.test", isDefault: true, scopes: IDENTITY_ONLY, connectedAt: connectTime(1) });
        const other = await seedConnection(db, { userId, service: GWS, email: "other@example.test", isDefault: false, scopes: IDENTITY_ONLY, connectedAt: connectTime(2) });
        const rejected = await together([connect(userId, "full@example.test", FULL_GRANT), setDefaultAccount(db, userId, GWS, other.accountId)]);
        return [...rejected, ...(await oneDefaultAmong(userId, ["full@example.test", "other@example.test"]))];
      });
      expect(wrong).toEqual([]);
    });

    it("a connect and a disconnect of the whole service at once end with no account, or with one that is the default, 20 times of 20", async () => {
      const wrong = await rounds(20, async () => {
        const { userId } = await threeAccounts();
        const rejected = await together([connect(userId, "d@example.test"), disconnectService(db, userId, GWS, "service_wide")]);
        const accounts = await accountsOf(userId);
        return [...rejected, ...(accounts.length === 0 ? [] : await oneDefaultAmong(userId, ["d@example.test"]))];
      });
      expect(wrong).toEqual([]);
    });

    it("a first connect and a disconnect of the only account at once never leave two defaults, 20 times of 20", async () => {
      const wrong = await rounds(20, async () => {
        const userId = await insertTestUser(db);
        const only = await seedConnection(db, { userId, service: GWS, email: "only@example.test", isDefault: true, scopes: FULL_GRANT, connectedAt: connectTime(1) });
        const rejected = await together([connect(userId, "new@example.test"), disconnectAccount(db, userId, only.accountId, "dashboard_button")]);
        return [...rejected, ...(await oneDefaultAmong(userId, ["new@example.test"]))];
      });
      expect(wrong).toEqual([]);
    });
  });

  describe("the rules a writer follows", () => {
    beforeAll(async () => {
      await db.execute(sql.raw(`DROP INDEX IF EXISTS ${ONE_DEFAULT_INDEX}`));
    });

    async function underPlan<T>(settings: readonly string[], write: (planned: Database) => Promise<T>): Promise<T> {
      return db.transaction(async (tx) => {
        for (const setting of settings) await tx.execute(sql.raw(`SET LOCAL ${setting}`));
        return write(tx as unknown as Database);
      });
    }

    describe.each(PLANS)("under $plan", ({ settings }) => {
      it("a connect that meets two default rows keeps the earlier connected and clears the other", async () => {
        const userId = await insertTestUser(db);
        // Seeded directly: no writer leaves this state.
        await seedConnection(db, { userId, service: GWS, email: "a-later@example.test", isDefault: true, scopes: FULL_GRANT, connectedAt: connectTime(2) });
        await seedConnection(db, { userId, service: GWS, email: "z-earlier@example.test", isDefault: true, scopes: FULL_GRANT, connectedAt: connectTime(1) });
        await underPlan(settings, (planned) => ensureUsableDefault(planned, userId, GWS));
        expect(await defaultsOf(userId)).toEqual(["z-earlier@example.test"]);
      });

      it("a promotion between two accounts connected at the same instant goes to the lower id", async () => {
        const userId = await insertTestUser(db);
        const tie = connectTime(1);
        // The default was just removed: two candidates, neither default. The
        // higher id is inserted first and sorts first by address.
        await seedConnection(db, { userId, service: GWS, email: "a-higher-id@example.test", isDefault: false, scopes: FULL_GRANT, connectedAt: tie, accountId: idRanked(2) });
        await seedConnection(db, { userId, service: GWS, email: "z-lower-id@example.test", isDefault: false, scopes: FULL_GRANT, connectedAt: tie, accountId: idRanked(1) });
        await underPlan(settings, (planned) => promoteNextDefault(planned, userId, GWS));
        expect(await defaultsOf(userId)).toEqual(["z-lower-id@example.test"]);
      });

      it("a default that grants nothing yields to the lower id of two equal grants changed at the same instant", async () => {
        const userId = await insertTestUser(db);
        await seedConnection(db, { userId, service: GWS, email: "m-identity@example.test", isDefault: true, scopes: IDENTITY_ONLY, connectedAt: connectTime(1) });
        await seedConnection(db, { userId, service: GWS, email: "a-higher-id@example.test", isDefault: false, scopes: FULL_GRANT, connectedAt: connectTime(2), accountId: idRanked(2) });
        await seedConnection(db, { userId, service: GWS, email: "z-lower-id@example.test", isDefault: false, scopes: FULL_GRANT, connectedAt: connectTime(3), accountId: idRanked(1) });
        await db.update(serviceConnections).set({ updatedAt: connectTime(9) }).where(eq(serviceConnections.userId, userId));
        await underPlan(settings, (planned) => ensureUsableDefault(planned, userId, GWS));
        expect(await defaultsOf(userId)).toEqual(["z-lower-id@example.test"]);
      });
    });

    it("a promotion still prefers a usable grant, then the earlier connected", async () => {
      const userId = await insertTestUser(db);
      const gone = await seedConnection(db, { userId, service: GWS, email: "default@example.test", isDefault: true, scopes: FULL_GRANT, connectedAt: connectTime(1) });
      await seedConnection(db, { userId, service: GWS, email: "identity@example.test", isDefault: false, scopes: IDENTITY_ONLY, connectedAt: connectTime(2) });
      await seedConnection(db, { userId, service: GWS, email: "later-full@example.test", isDefault: false, scopes: FULL_GRANT, connectedAt: connectTime(4) });
      await seedConnection(db, { userId, service: GWS, email: "earlier-full@example.test", isDefault: false, scopes: FULL_GRANT, connectedAt: connectTime(3) });
      await disconnectAccount(db, userId, gone.accountId, "dashboard_button");
      expect(await defaultsOf(userId)).toEqual(["earlier-full@example.test"]);
    });
  });
});
