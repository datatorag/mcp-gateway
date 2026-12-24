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
 *
 * A writer's two waits are bounded apart. For the writers' lock it gives up
 * at `DEFAULT_WRITER_LOCK_TIMEOUT_MS`. For a row it waits longer than a
 * token refresh can hold one: a reconnect and a disconnect queued behind a
 * refresh whose provider takes 8 seconds to answer both succeed.
 *
 * A disconnect tells the provider about the connections it read, and then
 * removes whatever is there. What it removes can differ from what it read:
 * a connect can commit in between, and a refresh it waited behind can have
 * written a new token pair. The provider is told about those too, once the
 * rows are gone, unless someone holds the account by then: another user,
 * or the same login, connected again behind the disconnect.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { connectedAccounts, serviceConnections, type Database } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../test-utils/db";
import { seedConnection } from "../test-utils/seed-connection";
import { storedTokens } from "../test-utils/stored-tokens";
import { openToken, sealedColumns } from "./token-crypto";

vi.mock("../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("./service-token", async (orig) => ({
  ...(await orig<typeof import("./service-token")>()),
  revokeUpstream: vi.fn(async () => true),
  attemptAtlassianRevokeUpstream: vi.fn(async () => "no_token"),
}));

const {
  DEFAULT_WRITER_LOCK_TIMEOUT_MS,
  DEFAULT_WRITER_ROW_LOCK_TIMEOUT_MS,
  disconnectAccount,
  disconnectService,
  ensureUsableDefault,
  keptForOthersNote,
  lockDefaultOf,
  promoteNextDefault,
  setDefaultAccount,
  upsertServiceAccount,
} = await import("./connected-accounts");
const { LOCKED_TOKEN_TIMEOUT_MS, refreshRotatingToken, resolveServiceToken, revokeUpstream } = await import("./service-token");

/**
 * The token pair of each revoke request made for one connection, in the
 * order they were made, opened the way the provider call opens them.
 */
function revokesOf(connectionId: string): Array<{ access: string | null; refresh: string | null }> {
  return vi
    .mocked(revokeUpstream)
    .mock.calls.filter(([, , row]) => row.rowId === connectionId)
    .map(([, sealed, row]) => {
      const open = (value: string | null | undefined, column: "access_token" | "refresh_token") =>
        value ? openToken(value, { table: "service_connections", column, ...row }) : null;
      return { access: open(sealed.accessTokenSealed, "access_token"), refresh: open(sealed.refreshTokenSealed, "refresh_token") };
    });
}

/** The pair `seedConnection` stores for a connection. */
const seededPair = (c: { connectionId: string }) => ({ access: `access-${c.connectionId}`, refresh: `refresh-${c.connectionId}` });

const GWS = "google-workspace";
/** A service whose refresh goes through `refreshRotatingToken`. */
const BREVO = "brevo";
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

describe("the bounds on a default writer's waits", () => {
  it("a writer waits for a row longer than a token refresh can hold it", () => {
    expect(DEFAULT_WRITER_ROW_LOCK_TIMEOUT_MS).toBeGreaterThan(LOCKED_TOKEN_TIMEOUT_MS);
  });
});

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

  /** How many sessions of this database are waiting for an advisory lock right now. */
  const waitingForALock = async (): Promise<number> =>
    Number([...(await db.execute(sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`))][0].n);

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

  /** The Postgres error code of a rejected call, through any wrapper. */
  const codeOf = (reason: unknown): unknown => {
    for (let e = reason as { code?: unknown; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
      if (e.code !== undefined) return e.code;
    }
    return undefined;
  };

  describe("a writer that cannot get the writers' lock", () => {
    /** Every row of the login's accounts and connections, as stored. */
    const rowsOf = async (userId: string) => ({
      accounts: await db.select().from(connectedAccounts).where(eq(connectedAccounts.userId, userId)).orderBy(connectedAccounts.id),
      connections: await db.select().from(serviceConnections).where(eq(serviceConnections.userId, userId)).orderBy(serviceConnections.id),
    });

    it("gives up at the lock timeout, changes nothing, and succeeds once the lock is free", async () => {
      // One login for each writer, all held at once, so the suite waits for
      // the timeout once and not once for each of them.
      type Login = Awaited<ReturnType<typeof threeAccounts>>;
      const writers: Array<{ writer: string; write: (u: Login) => Promise<unknown> }> = [
        { writer: "a connect", write: (u) => connect(u.userId, "d@example.test") },
        { writer: "a reconnect", write: (u) => connect(u.userId, "a@example.test") },
        { writer: "the default check after a connect", write: (u) => ensureUsableDefault(db, u.userId, GWS) },
        { writer: "a set-default", write: (u) => setDefaultAccount(db, u.userId, GWS, u.b) },
        { writer: "a promotion", write: (u) => promoteNextDefault(db, u.userId, GWS) },
        { writer: "a disconnect of one account", write: (u) => disconnectAccount(db, u.userId, u.a, "dashboard_button") },
        { writer: "a disconnect of the whole service", write: (u) => disconnectService(db, u.userId, GWS, "service_wide") },
      ];
      const logins: Login[] = [];
      for (let i = 0; i < writers.length; i++) logins.push(await threeAccounts());
      const before = await Promise.all(logins.map((u) => rowsOf(u.userId)));

      // A first writer, on a second connection, holds each login's lock.
      let letGo!: () => void;
      const released = new Promise<void>((r) => (letGo = r));
      let holding!: () => void;
      const held = new Promise<void>((r) => (holding = r));
      const holder = db.transaction(async (tx) => {
        for (const login of logins) await lockDefaultOf(tx, login.userId, GWS);
        holding();
        await released;
      });
      await held;

      const started = Date.now();
      const calls = writers.map((w, i) => {
        const call = { reason: undefined as unknown, fulfilled: false, ms: -1 };
        const settled = w.write(logins[i]).then(
          () => {
            call.fulfilled = true;
            call.ms = Date.now() - started;
          },
          (reason: unknown) => {
            call.reason = reason;
            call.ms = Date.now() - started;
          }
        );
        return { call, settled };
      });
      // It is the writers' lock each of them waits for, and nothing else.
      // Read as a value: nothing may throw while the holder is open.
      const allWaitOnTheLock = await until("every writer to wait for the writers' lock", async () => (await waitingForALock()) === writers.length).then(
        () => true,
        () => false
      );
      // Well past the lock's timeout and well short of the bound on a row
      // wait: a writer still waiting now is not bounded by the first.
      const BOUND_MS = 8_000;
      await Promise.race([Promise.all(calls.map((c) => c.settled)), new Promise((r) => setTimeout(r, BOUND_MS))]);
      const report = writers.map((w, i) => ({
        writer: w.writer,
        outcome: calls[i].call.ms < 0 ? `still waiting after ${BOUND_MS} ms` : calls[i].call.fulfilled ? "succeeded" : `refused, ${String(codeOf(calls[i].call.reason))}`,
        withinTheBound: calls[i].call.ms >= DEFAULT_WRITER_LOCK_TIMEOUT_MS - 250 && calls[i].call.ms < BOUND_MS,
      }));
      const after = await Promise.all(logins.map((u) => rowsOf(u.userId)));
      letGo();
      await holder;
      await Promise.all(calls.map((c) => c.settled));

      expect(BOUND_MS).toBeLessThan(DEFAULT_WRITER_ROW_LOCK_TIMEOUT_MS);
      expect(allWaitOnTheLock).toBe(true);
      // 55P03 is lock_not_available: what a lock timeout raises.
      expect(report).toEqual(writers.map((w) => ({ writer: w.writer, outcome: "refused, 55P03", withinTheBound: true })));
      expect(after).toEqual(before);

      // The same writes, with nothing held.
      for (const [i, w] of writers.entries()) {
        await w.write(logins[i]);
        const { accounts, defaults } = await serviceState(logins[i].userId);
        expect(accounts.length === 0 || defaults.length === 1, `${w.writer}, retried`).toBe(true);
      }
      expect((await accountsOf(logins[0].userId)).sort()).toEqual(["a@example.test", "b@example.test", "c@example.test", "d@example.test"]);
      expect(await defaultsOf(logins[3].userId)).toEqual(["b@example.test"]);
      expect(await defaultsOf(logins[5].userId)).toEqual(["b@example.test"]);
      expect(await accountsOf(logins[6].userId)).toEqual([]);
    }, 40_000);
  });

  describe("a writer queued behind a token refresh that holds its connection row", () => {
    /** How long the provider takes to answer: past the bound on the wait
     * for the writers' lock, within the time a refresh may hold the row. */
    const HOLD_MS = 8_000;

    /**
     * A real refresh of one seeded connection, whose provider answers after
     * `HOLD_MS`: the refresh keeps the row locked for that long. `held`
     * resolves once it has the row and is asking the provider.
     */
    function slowRefresh(conn: { connectionId: string; userId: string }, answer: () => Response) {
      let holding!: () => void;
      const held = new Promise<void>((r) => (holding = r));
      const outcome = refreshRotatingToken(db, { id: conn.connectionId, userId: conn.userId }, `refresh-${conn.connectionId}`, {
        label: "Fixture",
        call: async () => {
          holding();
          await new Promise((r) => setTimeout(r, HOLD_MS));
          return answer();
        },
        expiresAt: () => null,
      });
      return { held, outcome };
    }

    const refused = () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    const rotated = () => new Response(JSON.stringify({ access_token: "rotated-access", refresh_token: "rotated-refresh" }), { status: 200 });

    /** `write`, with how it ended and whether it waited out the hold. */
    async function queued(write: () => Promise<unknown>) {
      const started = Date.now();
      const outcome = await write().then(
        () => "succeeded",
        (reason: unknown) => `refused, ${String(codeOf(reason))}`
      );
      return { outcome, waitedOutTheHold: Date.now() - started >= HOLD_MS - 500 };
    }

    const connectionRows = async (connectionId: string) =>
      (await db.select({ id: serviceConnections.id }).from(serviceConnections).where(eq(serviceConnections.id, connectionId))).length;

    it("a reconnect succeeds, its tokens are the ones stored, and the refresh answers with them", async () => {
      expect(HOLD_MS).toBeGreaterThan(DEFAULT_WRITER_LOCK_TIMEOUT_MS);
      expect(HOLD_MS).toBeLessThan(LOCKED_TOKEN_TIMEOUT_MS);
      const userId = await insertTestUser(db);
      const email = "reconnect@example.test";
      const seeded = await seedConnection(db, { userId, service: BREVO, email, isDefault: true });
      // The provider refuses the old refresh token, as it does once the
      // user has granted access again.
      const refresh = slowRefresh({ ...seeded, userId }, refused);
      await refresh.held;

      const reconnect = await queued(() =>
        upsertServiceAccount(db, userId, BREVO, email, { access_token: "reconnect-access", refresh_token: "reconnect-refresh" }, null, new Date(Date.now() + 3600_000))
      );
      const refreshed = await refresh.outcome;

      expect(reconnect).toEqual({ outcome: "succeeded", waitedOutTheHold: true });
      expect(await storedTokens(db, { id: seeded.connectionId })).toMatchObject({ access: "reconnect-access", refresh: "reconnect-refresh" });
      // The refresh looked at the row again before calling the grant dead,
      // and found the reconnect's tokens there.
      expect(refreshed).toEqual({ token: "reconnect-access" });
    }, 30_000);

    it("a disconnect of the whole service, and of one account, succeeds, the row is gone, and the provider is told to revoke the pair the refresh wrote", async () => {
      const whole = { userId: await insertTestUser(db) };
      const wholeConn = await seedConnection(db, { userId: whole.userId, service: BREVO, email: "whole-service@example.test", isDefault: true });
      const one = { userId: await insertTestUser(db) };
      const oneConn = await seedConnection(db, { userId: one.userId, service: BREVO, email: "one-account@example.test", isDefault: true, connectedAt: connectTime(1) });
      const keptConn = await seedConnection(db, { userId: one.userId, service: BREVO, email: "kept@example.test", isDefault: false, connectedAt: connectTime(2) });

      const refreshes = [slowRefresh({ ...wholeConn, userId: whole.userId }, rotated), slowRefresh({ ...oneConn, userId: one.userId }, rotated)];
      await Promise.all(refreshes.map((r) => r.held));

      const [wholeService, oneAccount] = await Promise.all([
        queued(() => disconnectService(db, whole.userId, BREVO, "service_wide")),
        queued(() => disconnectAccount(db, one.userId, oneConn.accountId, "dashboard_button")),
      ]);
      const refreshed = await Promise.all(refreshes.map((r) => r.outcome));

      expect({ wholeService, oneAccount }).toEqual({
        wholeService: { outcome: "succeeded", waitedOutTheHold: true },
        oneAccount: { outcome: "succeeded", waitedOutTheHold: true },
      });
      // Each refresh succeeded and wrote its new pair while the disconnect
      // waited for the row. The disconnect had read the old pair, and the
      // row it removed held the new one: the provider is told about both.
      expect(refreshed).toEqual([{ token: "rotated-access" }, { token: "rotated-access" }]);
      const rotatedPair = { access: "rotated-access", refresh: "rotated-refresh" };
      expect({ wholeService: revokesOf(wholeConn.connectionId), oneAccount: revokesOf(oneConn.connectionId), kept: revokesOf(keptConn.connectionId) }).toEqual({
        wholeService: [seededPair(wholeConn), rotatedPair],
        oneAccount: [seededPair(oneConn), rotatedPair],
        kept: [],
      });
      expect(await connectionRows(wholeConn.connectionId)).toBe(0);
      expect(await connectionRows(oneConn.connectionId)).toBe(0);
      const left = await db
        .select({ email: connectedAccounts.accountEmail, isDefault: connectedAccounts.isDefault })
        .from(connectedAccounts)
        .where(eq(connectedAccounts.userId, one.userId));
      expect(left).toEqual([{ email: "kept@example.test", isDefault: true }]);
      expect(await db.select({ id: connectedAccounts.id }).from(connectedAccounts).where(eq(connectedAccounts.userId, whole.userId))).toEqual([]);
    }, 30_000);
  });

  describe("a disconnect tells the provider about every connection it removes", () => {
    /** Addresses no other login in this database holds. An account another
     * login also holds is not revoked, and the tests above share theirs. */
    let tag = "";
    const at = (name: string) => `${name}-${tag}@example.test`;

    beforeEach(() => {
      tag = randomUUID().slice(0, 8);
    });

    afterEach(() => {
      vi.mocked(revokeUpstream).mockReset();
      vi.mocked(revokeUpstream).mockImplementation(async () => true);
      vi.restoreAllMocks();
    });

    /**
     * Holds a disconnect between its read and its removal: the provider
     * call for each of the `count` connections it read does not answer
     * until `release`. `reached(disconnect)` resolves once all of them are
     * out, and rejects if the disconnect ends without making them.
     */
    function holdAtRevoke(count: number) {
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      let allOut!: () => void;
      const everyCallOut = new Promise<void>((r) => (allOut = r));
      let out = 0;
      for (let i = 0; i < count; i++) {
        vi.mocked(revokeUpstream).mockImplementationOnce(async () => {
          if (++out === count) allOut();
          await released;
          return true;
        });
      }
      const reached = (disconnect: Promise<unknown>) => {
        const endedEarly = disconnect.then(() => {
          if (out < count) throw new Error(`the disconnect ended after ${out} of ${count} provider calls`);
        });
        endedEarly.catch(() => undefined);
        return Promise.race([everyCallOut, endedEarly]);
      };
      return { reached, release };
    }

    const account = (userId: string, email: string, n: number) =>
      seedConnection(db, { userId, service: GWS, email, isDefault: n === 1, scopes: FULL_GRANT, connectedAt: connectTime(n) });

    /** The connection behind one of a login's accounts. */
    const connectionOf = async (userId: string, email: string): Promise<string> =>
      (
        await db
          .select({ id: connectedAccounts.serviceConnectionId })
          .from(connectedAccounts)
          .where(and(eq(connectedAccounts.userId, userId), eq(connectedAccounts.connectorType, GWS), eq(connectedAccounts.accountEmail, email)))
      )[0].id;

    const connectionsLeft = async (userId: string) =>
      (await db.select({ id: serviceConnections.id }).from(serviceConnections).where(eq(serviceConnections.userId, userId))).length;

    /**
     * Holds the writers' lock of a login's service. A disconnect started
     * now reads its rows, tells the provider about them, and then waits
     * here before it removes anything. `release` lets the waiting writers
     * go, in the order they arrived.
     */
    async function holdWritersLock(userId: string) {
      let letGo!: () => void;
      const released = new Promise<void>((r) => (letGo = r));
      let holding!: () => void;
      const held = new Promise<void>((r) => (holding = r));
      const holder = db.transaction(async (tx) => {
        await lockDefaultOf(tx, userId, GWS);
        holding();
        await released;
      });
      await held;
      return {
        release: async () => {
          letGo();
          await holder;
        },
      };
    }

    const writersWaiting = (count: number, what: string) => until(what, async () => (await waitingForALock()) === count);

    /** What a refresh that rotates the pair writes to the row. */
    const rotate = (userId: string, connectionId: string) =>
      db
        .update(serviceConnections)
        .set(sealedColumns("service_connections", { userId, rowId: connectionId }, { accessToken: "rotated-access", refreshToken: "rotated-refresh" }))
        .where(eq(serviceConnections.id, connectionId));
    const rotatedPair = { access: "rotated-access", refresh: "rotated-refresh" };

    /** Both disconnects, for a login with one account. */
    const DISCONNECTS = [
      { of: "one account", disconnect: (userId: string, accountId: string) => disconnectAccount(db, userId, accountId, "dashboard_button"), done: {} },
      { of: "the whole service", disconnect: (userId: string, _accountId: string) => disconnectService(db, userId, GWS, "service_wide"), done: { disconnected: 1 } },
    ];

    it.each(DISCONNECTS)(
      "a disconnect of $of does not revoke a rotated pair once the same login has connected the account again",
      async ({ disconnect, done }) => {
        const userId = await insertTestUser(db);
        const a = await account(userId, at("a"), 1);
        const lock = await holdWritersLock(userId);
        try {
          const disconnecting = watched(disconnect(userId, a.accountId));
          await writersWaiting(1, "the disconnect to wait before its removal");
          await rotate(userId, a.connectionId);
          // The same login connects the account again. It waits its turn
          // behind the disconnect, and finds no account when it gets it.
          const reconnecting = watched(connect(userId, at("a")));
          await writersWaiting(2, "the reconnect to wait behind the disconnect");
          await lock.release();

          // Completed, and with no note: no other user holds the account.
          expect(await disconnecting.done).toEqual(done);
          await reconnecting.done;
          const again = await connectionOf(userId, at("a"));
          expect(again).not.toBe(a.connectionId);
          // Only the pair that was read. The rotated pair is not sent:
          // revoking it could end the grant the new connection uses.
          expect({ removed: revokesOf(a.connectionId), again: revokesOf(again) }).toEqual({ removed: [seededPair(a)], again: [] });
          expect(await storedTokens(db, { id: again })).toMatchObject({ access: `t-${at("a")}`, refresh: "r" });
          expect(await serviceState(userId)).toEqual({ accounts: [at("a")], defaults: [at("a")] });
        } finally {
          await lock.release();
        }
      },
      20_000
    );

    it.each(DISCONNECTS)(
      "a disconnect of $of revokes a rotated pair once the other user who held the account has left, and says nothing of them",
      async ({ disconnect, done }) => {
        const other = await insertTestUser(db);
        const theirs = await seedConnection(db, { userId: other, service: GWS, email: at("shared"), isDefault: true, scopes: FULL_GRANT });
        const userId = await insertTestUser(db);
        const mine = await account(userId, at("shared"), 1);
        const lock = await holdWritersLock(userId);
        try {
          const disconnecting = watched(disconnect(userId, mine.accountId));
          await writersWaiting(1, "the disconnect to wait before its removal");
          // Another user held the account, so the provider was not asked.
          expect(revokesOf(mine.connectionId)).toEqual([]);
          // That user leaves, and a refresh rotates the pair.
          await disconnectService(db, other, GWS, "service_wide");
          await rotate(userId, mine.connectionId);
          await lock.release();

          // Nobody holds the account now: the pair the row held is revoked,
          // and no note says another user still holds it.
          expect(await disconnecting.done).toEqual(done);
          expect({ mine: revokesOf(mine.connectionId), theirs: revokesOf(theirs.connectionId) }).toEqual({ mine: [rotatedPair], theirs: [] });
          expect(await connectionsLeft(userId)).toBe(0);
        } finally {
          await lock.release();
        }
      },
      20_000
    );

    it("with nothing changed in between, the provider is told once for each connection", async () => {
      const userId = await insertTestUser(db);
      const [a, b, c] = [await account(userId, at("a"), 1), await account(userId, at("b"), 2), await account(userId, at("c"), 3)];
      const told = () => [a, b, c].map((conn) => revokesOf(conn.connectionId));

      expect(await disconnectAccount(db, userId, a.accountId, "dashboard_button")).toEqual({});
      expect(told()).toEqual([[seededPair(a)], [], []]);

      expect(await disconnectService(db, userId, GWS, "service_wide")).toEqual({ disconnected: 2 });
      expect(told()).toEqual([[seededPair(a)], [seededPair(b)], [seededPair(c)]]);
      expect(await connectionsLeft(userId)).toBe(0);
    });

    it("a connect that commits between the read and the removal is removed with the rest, and the provider is told about it too", async () => {
      const userId = await insertTestUser(db);
      const [a, b] = [await account(userId, at("a"), 1), await account(userId, at("b"), 2)];
      const hold = holdAtRevoke(2);
      try {
        const disconnecting = watched(disconnectService(db, userId, GWS, "service_wide"));
        await hold.reached(disconnecting.done);
        // The disconnect has read a and b. This one it never read.
        await connect(userId, at("new"));
        const late = await connectionOf(userId, at("new"));
        hold.release();

        expect(await disconnecting.done).toEqual({ disconnected: 3 });
        expect(await serviceState(userId)).toEqual({ accounts: [], defaults: [] });
        expect(await connectionsLeft(userId)).toBe(0);
        // Each exactly once, the late one with its own tokens.
        expect({ a: revokesOf(a.connectionId), b: revokesOf(b.connectionId), late: revokesOf(late) }).toEqual({
          a: [seededPair(a)],
          b: [seededPair(b)],
          late: [{ access: `t-${at("new")}`, refresh: "r" }],
        });
      } finally {
        hold.release();
      }
    }, 20_000);

    it("a late connection of an account another user also holds is removed and not revoked", async () => {
      const other = await insertTestUser(db);
      const theirs = await seedConnection(db, { userId: other, service: GWS, email: at("shared"), isDefault: true, scopes: FULL_GRANT });
      const userId = await insertTestUser(db);
      const a = await account(userId, at("a"), 1);
      const hold = holdAtRevoke(1);
      try {
        const disconnecting = watched(disconnectService(db, userId, GWS, "service_wide"));
        await hold.reached(disconnecting.done);
        await connect(userId, at("shared"));
        const late = await connectionOf(userId, at("shared"));
        hold.release();

        expect(await disconnecting.done).toEqual({ disconnected: 2, note: keptForOthersNote(GWS) });
        expect(await serviceState(userId)).toEqual({ accounts: [], defaults: [] });
        expect(await connectionsLeft(userId)).toBe(0);
        expect({ a: revokesOf(a.connectionId), late: revokesOf(late), theirs: revokesOf(theirs.connectionId) }).toEqual({
          a: [seededPair(a)],
          late: [],
          theirs: [],
        });
        // The other user's account is as it was.
        expect(await accountsOf(other)).toEqual([at("shared")]);
        expect(await storedTokens(db, { id: theirs.connectionId })).toMatchObject({ access: theirs.accessToken });
      } finally {
        hold.release();
      }
    }, 20_000);

    it("a provider call that throws for a late connection does not fail the disconnect", async () => {
      const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const userId = await insertTestUser(db);
      const a = await account(userId, at("a"), 1);
      const hold = holdAtRevoke(1);
      // The next request after the held one is the late connection's.
      vi.mocked(revokeUpstream).mockRejectedValueOnce(new Error(`provider down, token=t-${at("new")}`));
      try {
        const disconnecting = watched(disconnectService(db, userId, GWS, "service_wide"));
        await hold.reached(disconnecting.done);
        await connect(userId, at("new"));
        const late = await connectionOf(userId, at("new"));
        hold.release();

        expect(await disconnecting.done).toEqual({ disconnected: 2 });
        expect(await serviceState(userId)).toEqual({ accounts: [], defaults: [] });
        expect(await connectionsLeft(userId)).toBe(0);
        // It was asked, once, and what it threw is not what was logged.
        expect({ a: revokesOf(a.connectionId).length, late: revokesOf(late).length }).toEqual({ a: 1, late: 1 });
        expect(warned.mock.calls.flat().join("\n")).not.toContain(`t-${at("new")}`);
      } finally {
        hold.release();
      }
    }, 20_000);
  });

  it("once a writer holds the writers' lock, its transaction waits for a row up to the row bound", async () => {
    const userId = await insertTestUser(db);
    const inForce = await db.transaction(async (tx) => {
      await lockDefaultOf(tx, userId, GWS);
      // In milliseconds, the unit Postgres keeps the setting in.
      return [...(await tx.execute(sql`SELECT setting FROM pg_settings WHERE name = 'lock_timeout'`))][0].setting;
    });
    expect(Number(inForce)).toBe(DEFAULT_WRITER_ROW_LOCK_TIMEOUT_MS);
  });

  it("a writer's lock timeout ends with its transaction", async () => {
    const { userId, b } = await threeAccounts();
    await setDefaultAccount(db, userId, GWS, b);
    // Asked on several pooled connections, whichever the writer used.
    const shown = await Promise.all(Array.from({ length: 12 }, () => db.execute(sql`SHOW lock_timeout`)));
    expect(shown.map((rows) => [...rows][0].lock_timeout)).toEqual(Array.from({ length: 12 }, () => "0"));
  });

  const indexDefinitions = async () =>
    (
      await db.execute(sql`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = ${ONE_DEFAULT_INDEX}`)
    ).map((r) => r.indexdef);

  // Before the two runs, while the index is still there.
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
