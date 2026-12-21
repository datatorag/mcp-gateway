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
 * (`disconnectService`) sets no flag, but it removes the default with the
 * rest, so it takes the same lock: a connect at the same moment either
 * commits first and is removed too, or runs after and starts the service
 * again as its default. Those two orders are driven one at a time, by
 * holding one writer at its commit while the other starts.
 *
 * The same harness runs twice on a real Postgres: on the table as it is, and
 * with a unique index that allows one default row per login, space, and
 * service. Postgres checks a unique index row by row, so the second run
 * also proves no writer holds two default rows for a moment, even inside
 * one statement. A writer that lost a race would show here as a rejected
 * call or as a second default row.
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

/** One default per login, space, and service. Postgres 15 and later take
 * NULLS NOT DISTINCT on an index, which makes the personal space (a null
 * organization_id) one value. */
const ONE_DEFAULT_INDEX = "connected_accounts_one_default_test_uq";
const CREATE_ONE_DEFAULT_INDEX = `CREATE UNIQUE INDEX ${ONE_DEFAULT_INDEX} ON connected_accounts (user_id, organization_id, connector_type) NULLS NOT DISTINCT WHERE is_default`;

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

  /** The nine writes of the sequence test, for a login from `threeAccounts`,
   * each with the default it leaves when they run in this order. */
  function nineWrites(userId: string, ids: { a: string; b: string; c: string }): Array<[string, () => Promise<unknown>, string]> {
    const { a, b, c } = ids;
    return [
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
  }

  /** How many sessions are waiting for an advisory lock right now. */
  const waitingForALock = async (): Promise<number> =>
    Number([...(await db.execute(sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`))][0].n);

  async function until(what: string, reached: () => Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (!(await reached())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** `call`, with whether it has finished yet. */
  function watched<T>(call: Promise<T>) {
    const state = { settled: false };
    const done = call.finally(() => {
      state.settled = true;
    });
    done.catch(() => undefined);
    return { state, done };
  }

  /**
   * Holds the next transaction of `userId` that inserts (or deletes) an
   * account at its COMMIT, until `resume` is called: everything it wrote is
   * done, none of it is visible to anyone else, and it still holds every
   * lock it took. That is the moment a second writer has to be kept out of.
   *
   * A deferred constraint trigger, which runs at commit, takes an advisory
   * lock that a transaction opened here already holds. No product code
   * knows about it. `remove` drops the trigger.
   */
  async function holdAtCommit(userId: string, write: "INSERT" | "DELETE") {
    const key = 730_021;
    const trigger = `test_hold_at_commit_${write.toLowerCase()}`;
    await db.execute(
      sql.raw(
        `CREATE OR REPLACE FUNCTION test_hold_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(${key}); RETURN NULL; END $$`
      )
    );
    await db.execute(
      sql.raw(
        `CREATE CONSTRAINT TRIGGER ${trigger} AFTER ${write} ON connected_accounts DEFERRABLE INITIALLY DEFERRED ` +
          `FOR EACH ROW WHEN (${write === "INSERT" ? "NEW" : "OLD"}.user_id = '${userId}') EXECUTE FUNCTION test_hold_at_commit()`
      )
    );
    let letGo!: () => void;
    const until_resumed = new Promise<void>((r) => (letGo = r));
    let holding!: () => void;
    const held = new Promise<void>((r) => (holding = r));
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql.raw(`SELECT pg_advisory_xact_lock(${key})`));
      holding();
      await until_resumed;
    });
    await held;
    return {
      resume: async () => {
        letGo();
        await holder;
      },
      remove: async () => {
        letGo();
        await holder;
        await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${trigger} ON connected_accounts`));
      },
    };
  }

  /** A login with accounts a (the default) and b. */
  async function twoAccounts(): Promise<string> {
    const userId = await insertTestUser(db);
    await seedConnection(db, { userId, service: GWS, email: "a@example.test", isDefault: true, scopes: FULL_GRANT, connectedAt: connectTime(1) });
    await seedConnection(db, { userId, service: GWS, email: "b@example.test", isDefault: false, scopes: FULL_GRANT, connectedAt: connectTime(2) });
    return userId;
  }

  const serviceState = async (userId: string) => ({ accounts: await accountsOf(userId), defaults: await defaultsOf(userId) });

  describe("the rules a writer follows", () => {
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

  describe.each([
    { table: "on the table as it is", index: false },
    { table: "with one default per login, space, and service enforced by a unique index", index: true },
  ])("$table", ({ index }) => {
    beforeAll(async () => {
      if (!index) return;
      // The rows above include two-default states seeded on purpose.
      await db.delete(serviceConnections);
      await db.execute(sql.raw(CREATE_ONE_DEFAULT_INDEX));
    });

    afterAll(async () => {
      if (index) await db.execute(sql.raw(`DROP INDEX IF EXISTS ${ONE_DEFAULT_INDEX}`));
    });

    it("the writers, one after another, each leave one default", async () => {
      const { userId, ...ids } = await threeAccounts();
      for (const [step, write, expected] of nineWrites(userId, ids)) {
        await write();
        expect(await defaultsOf(userId), step).toEqual([expected]);
      }
    });

    it("with a disconnect of the whole service at any point in that sequence, a service with accounts always has one default", async () => {
      const broken: string[] = [];
      // Before the first write, between each two, and after the last.
      for (let at = 0; at <= 9; at++) {
        const { userId, ...ids } = await threeAccounts();
        const writes = nineWrites(userId, ids).map(([step, write]) => [step, write] as const);
        writes.splice(at, 0, ["a disconnect of the whole service", () => disconnectService(db, userId, GWS, "service_wide")]);
        for (const [step, write] of writes) {
          await write();
          const { accounts, defaults } = await serviceState(userId);
          if (accounts.length > 0 && defaults.length !== 1) {
            broken.push(`whole-service disconnect at ${at}, after "${step}": ${accounts.length} accounts, ${defaults.length} defaults`);
          }
        }
        // The disconnect removed every account there was when it ran.
        if (at === 9 && (await accountsOf(userId)).length !== 0) broken.push("accounts left after a final whole-service disconnect");
      }
      expect(broken).toEqual([]);
    });

    it("a disconnect of the whole service waits for a connect that is about to commit, and removes its account with the rest", async () => {
      const userId = await twoAccounts();
      const hold = await holdAtCommit(userId, "INSERT");
      try {
        // The connect has seen a and b and written its account, not the default.
        const connecting = watched(connect(userId, "new@example.test"));
        await until("the connect to reach its commit", async () => (await waitingForALock()) === 1);
        const disconnecting = watched(disconnectService(db, userId, GWS, "service_wide"));
        await until("the disconnect to finish or to wait", async () => disconnecting.state.settled || (await waitingForALock()) === 2);
        const waited = !disconnecting.state.settled;
        await hold.resume();
        await Promise.all([connecting.done, disconnecting.done]);
        // Never the new account alone with no default.
        expect(await serviceState(userId)).toEqual({ accounts: [], defaults: [] });
        expect(waited).toBe(true);
      } finally {
        await hold.remove();
      }
    });

    it("a connect waits for a disconnect of the whole service that is about to commit, and starts the service again as its default", async () => {
      const userId = await twoAccounts();
      const hold = await holdAtCommit(userId, "DELETE");
      try {
        const disconnecting = watched(disconnectService(db, userId, GWS, "service_wide"));
        await until("the disconnect to reach its commit", async () => (await waitingForALock()) === 1);
        const connecting = watched(connect(userId, "new@example.test"));
        await until("the connect to finish or to wait", async () => connecting.state.settled || (await waitingForALock()) === 2);
        const waited = !connecting.state.settled;
        await hold.resume();
        await Promise.all([connecting.done, disconnecting.done]);
        expect(await serviceState(userId)).toEqual({ accounts: ["new@example.test"], defaults: ["new@example.test"] });
        expect(waited).toBe(true);
      } finally {
        await hold.remove();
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

    it("a set-default and a disconnect of the whole service at once end with no account, 20 times of 20", async () => {
      const wrong = await rounds(20, async () => {
        const { userId, b } = await threeAccounts();
        const rejected = await together([setDefaultAccount(db, userId, GWS, b), disconnectService(db, userId, GWS, "service_wide")]);
        const accounts = await accountsOf(userId);
        return [...rejected, ...(accounts.length === 0 ? [] : [`${accounts.length} accounts`])];
      });
      expect(wrong).toEqual([]);
    });

    it("a disconnect of the default and a disconnect of the whole service at once end with no account, 20 times of 20", async () => {
      const wrong = await rounds(20, async () => {
        const { userId, a } = await threeAccounts();
        const rejected = await together([disconnectAccount(db, userId, a, "dashboard_button"), disconnectService(db, userId, GWS, "service_wide")]);
        const accounts = await accountsOf(userId);
        return [...rejected, ...(accounts.length === 0 ? [] : [`${accounts.length} accounts`])];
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
});
