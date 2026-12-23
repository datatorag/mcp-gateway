/**
 * The locked refresh (`refreshRotatingToken`), for any provider: how many
 * database connections it may hold, and what callers at once are handed.
 *
 * A locked refresh holds a database connection for as long as its provider
 * takes, and the pool it comes from serves every request. So one connection
 * has one refresh in progress in a process and every caller meanwhile is
 * handed that refresh's outcome; only a few refreshes run at once, the rest
 * waiting in memory for a bounded time; and the wait for the row lock is
 * bounded too.
 *
 * Real Postgres on the test pool, which is the driver's default size, as
 * production's is: what is measured is how many of its connections a refresh
 * holds, read from `pg_stat_activity` over a connection of the test's own,
 * and whether an unrelated query on the pool still answers. The token
 * endpoint is one the test holds open.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** The waits a test shortens; null leaves the real one. */
const limits = vi.hoisted(() => ({ slotWaitMs: null as number | null, lockTimeoutMs: null as number | null }));
vi.mock("./refresh-limits", async (orig) => {
  const real = await orig<typeof import("./refresh-limits")>();
  return {
    ...real,
    get REFRESH_SLOT_WAIT_MS() {
      return limits.slotWaitMs ?? real.REFRESH_SLOT_WAIT_MS;
    },
    get REFRESH_LOCK_TIMEOUT_MS() {
      return limits.lockTimeoutMs ?? real.REFRESH_LOCK_TIMEOUT_MS;
    },
  };
});
vi.mock("@/lib/google-revoke", () => ({ revokeGoogleToken: vi.fn(async () => true) }));

import postgres from "postgres";
import { sql } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { getTestDb, stopTestDb, insertTestUser, isDockerAvailable, testDbUrl } from "../test-utils/db";
import { seedConnection } from "../test-utils/seed-connection";
import { storedTokens } from "../test-utils/stored-tokens";
import { LOCKED_TOKEN_TIMEOUT_MS, refreshRotatingToken, type ConnectionRef, type RefreshOutcome } from "./service-token";

type Answer = { status: number; body: unknown };
const NEW_PAIR: Answer = { status: 200, body: { access_token: "access-new", refresh_token: "refresh-new", expires_in: 3600 } };
const INVALID_GRANT: Answer = { status: 400, body: { error: "invalid_grant" } };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A token endpoint the test holds open: a request waits until the test
 * answers it, or until its signal ends it, as fetch's would. */
class HeldEndpoint {
  asked: Array<{ refreshToken: string; answer: (a: Answer) => void }> = [];
  /** Answer every request at once with this, instead of holding it. */
  answerWith: Answer | null = null;
  /** Runs when a request arrives, before it is held or answered. */
  onAsked: (() => Promise<void>) | null = null;
  /** What happened, in the order it happened: a held request ended by its
   * signal, and whatever a test writes down beside that. */
  log: string[] = [];

  call = async (refreshToken: string, signal: AbortSignal): Promise<Response> => {
    const response = (a: Answer) => new Response(JSON.stringify(a.body), { status: a.status });
    const held = new Promise<Response>((resolve, reject) => {
      this.asked.push({ refreshToken, answer: (a) => resolve(response(a)) });
      signal.addEventListener("abort", () => {
        this.log.push("the bound ran out");
        reject(signal.reason);
      });
    });
    if (this.onAsked) await this.onAsked();
    return this.answerWith ? response(this.answerWith) : held;
  };

  provider() {
    return { label: "test", call: this.call, expiresAt: () => new Date(Date.now() + 3600_000) };
  }
}

const isTimeout = (o: RefreshOutcome) =>
  !!o && "failure" in o && o.failure.kind === "transient" && o.failure.reason === "timeout";

describe.skipIf(!isDockerAvailable())("refreshRotatingToken: callers at once", () => {
  let db: Database;
  /** A connection of the test's own, outside the pool under test. */
  let observer: ReturnType<typeof postgres>;
  let endpoint: HeldEndpoint;
  /** What the bound on the provider call is cut to; null leaves ten seconds. */
  let providerBoundMs: number | null;

  beforeAll(async () => {
    db = await getTestDb();
    observer = postgres(testDbUrl(), { max: 1 });
  }, 120_000);
  afterAll(async () => {
    await observer.end();
    await stopTestDb();
  });

  beforeEach(() => {
    endpoint = new HeldEndpoint();
    providerBoundMs = null;
    limits.slotWaitMs = null;
    limits.lockTimeoutMs = null;
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) =>
      realTimeout(ms === LOCKED_TOKEN_TIMEOUT_MS && providerBoundMs !== null ? providerBoundMs : ms)
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** `count` connections of one user, each holding its own pair. */
  async function connections(count: number): Promise<Array<{ ref: ConnectionRef; presented: string }>> {
    const userId = await insertTestUser(db);
    const seeded = [];
    for (let i = 0; i < count; i++) {
      const { connectionId } = await seedConnection(db, {
        userId,
        service: "example",
        email: `person-${i}@example.test`,
        isDefault: i === 0,
      });
      seeded.push({ ref: { id: connectionId, userId }, presented: `refresh-${connectionId}` });
    }
    return seeded;
  }

  /** How many transactions are open in the test database: each is one
   * connection held, whether it waits on the provider or on a row lock. */
  async function openTransactions(): Promise<number> {
    const [row] = await observer<Array<{ n: number }>>`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid() and xact_start is not null`;
    return row.n;
  }

  /** How long an unrelated query on the pool under test takes to answer. */
  async function unrelatedQueryMs(): Promise<number> {
    const started = Date.now();
    await db.execute(sql`select 1`);
    return Date.now() - started;
  }

  /** Take a connection's row lock from outside the pool and keep it until
   * released. `locked` resolves once the lock is held. */
  function holdRow(connectionId: string) {
    const client = postgres(testDbUrl(), { max: 1 });
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let gotLock!: () => void;
    const locked = new Promise<void>((r) => (gotLock = r));
    const done = client.begin(async (tx) => {
      await tx.unsafe("select id from service_connections where id = $1 for update", [connectionId]);
      gotLock();
      await released;
    });
    return {
      locked,
      release: async () => {
        release();
        await done;
        await client.end();
      },
    };
  }

  /** Wait until a statement is queued on a row lock of service_connections. */
  async function untilQueuedOnTheRow() {
    for (let i = 0; i < 100; i++) {
      const [row] = await observer<Array<{ n: number }>>`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock' and query ilike '%service_connections%'`;
      if (row.n > 0) return;
      await sleep(20);
    }
    throw new Error("nothing queued on the row lock");
  }

  it("the real bounds: four refreshes at once, fifteen seconds for a place, twelve for the row, ten for the provider", async () => {
    const real = await vi.importActual<typeof import("./refresh-limits")>("./refresh-limits");
    expect(real).toMatchObject({ MAX_REFRESH_FLIGHTS: 4, REFRESH_SLOT_WAIT_MS: 15_000, REFRESH_LOCK_TIMEOUT_MS: 12_000 });
    expect(LOCKED_TOKEN_TIMEOUT_MS).toBe(10_000);
    // The row wait outlasts a provider call in another process.
    expect(real.REFRESH_LOCK_TIMEOUT_MS).toBeGreaterThan(LOCKED_TOKEN_TIMEOUT_MS);
  });

  it("30 calls for one connection, the endpoint hung: asked once, one connection held, all answered at one bound, the pool free", async () => {
    const [{ ref, presented }] = await connections(1);
    // Long enough for the looks below to be taken while the endpoint is
    // still hung, on a busy machine too.
    providerBoundMs = 3_000;
    const started = Date.now();
    const calls = Array.from({ length: 30 }, () =>
      refreshRotatingToken(db, ref, presented, endpoint.provider()).then((outcome) => {
        endpoint.log.push("a caller was answered");
        return outcome;
      })
    );
    // Waits for the request to arrive, not for a length of time.
    await vi.waitFor(() => expect(endpoint.asked).toHaveLength(1), { timeout: 10_000, interval: 10 });
    const open = await openTransactions();
    await unrelatedQueryMs();
    endpoint.log.push("an unrelated query was answered");
    const outcomes = await Promise.all(calls);
    const elapsedMs = Date.now() - started;

    // "At one bound" and "the pool free" are read from what happened, never
    // from the clock, which a busy machine stretches: one provider call was
    // put under a bound, the unrelated query was answered while that call
    // still hung, the bound ran out once, and all thirty callers were
    // answered after it and by nothing else.
    expect({
      timesTheEndpointWasAsked: endpoint.asked.length,
      transactionsOpenWhileItHung: open,
      callersAnsweredTimeout: outcomes.filter(isTimeout).length,
      differentOutcomesHandedOut: new Set(outcomes).size,
      providerCallsPutUnderABound: vi
        .mocked(AbortSignal.timeout)
        .mock.calls.filter(([ms]) => ms === LOCKED_TOKEN_TIMEOUT_MS).length,
      whatHappenedInOrder: endpoint.log,
    }).toEqual({
      timesTheEndpointWasAsked: 1,
      transactionsOpenWhileItHung: 1,
      callersAnsweredTimeout: 30,
      differentOutcomesHandedOut: 1,
      providerCallsPutUnderABound: 1,
      whatHappenedInOrder: [
        "an unrelated query was answered",
        "the bound ran out",
        ...Array.from({ length: 30 }, () => "a caller was answered"),
      ],
    });
    // A ceiling only, far below thirty bounds in a row.
    expect(elapsedMs).toBeLessThan(15_000);
  });

  it("30 calls for one connection, the endpoint refusing the grant: asked once, and every caller holds the one refusal", async () => {
    const [{ ref, presented }] = await connections(1);
    endpoint.answerWith = INVALID_GRANT;
    const outcomes = await Promise.all(
      Array.from({ length: 30 }, () => refreshRotatingToken(db, ref, presented, endpoint.provider()))
    );
    expect({
      timesTheEndpointWasAsked: endpoint.asked.length,
      differentOutcomesHandedOut: new Set(outcomes).size,
    }).toEqual({ timesTheEndpointWasAsked: 1, differentOutcomesHandedOut: 1 });
    expect(outcomes[0]).toEqual({
      failure: {
        kind: "permanent",
        reason: "invalid_grant",
        answer: { status: 400, error: "invalid_grant", description: null },
      },
    });
  });

  it("30 calls for one connection, the endpoint healthy: asked once, one pair stored, every caller holds the new token", async () => {
    const [{ ref, presented }] = await connections(1);
    endpoint.answerWith = NEW_PAIR;
    const outcomes = await Promise.all(
      Array.from({ length: 30 }, () => refreshRotatingToken(db, ref, presented, endpoint.provider()))
    );
    expect(endpoint.asked).toHaveLength(1);
    expect(outcomes).toEqual(Array.from({ length: 30 }, () => ({ token: "access-new" })));
    expect(await storedTokens(db, { id: ref.id })).toMatchObject({ access: "access-new", refresh: "refresh-new" });
  });

  it("a caller that presents another refresh token than the refresh in progress is handed that refresh's outcome", async () => {
    const [{ ref, presented }] = await connections(1);
    const first = refreshRotatingToken(db, ref, presented, endpoint.provider());
    const second = refreshRotatingToken(db, ref, "refresh-read-at-another-time", endpoint.provider());
    await vi.waitFor(() => expect(endpoint.asked).toHaveLength(1));
    endpoint.asked[0].answer(NEW_PAIR);
    expect(await Promise.all([first, second])).toEqual([{ token: "access-new" }, { token: "access-new" }]);
    expect(endpoint.asked.map((a) => a.refreshToken)).toEqual([presented]);
  });

  it("a caller with another user's id for the same row does not join, and is handed nothing of the row", async () => {
    const [{ ref, presented }] = await connections(1);
    const otherUserId = await insertTestUser(db);
    const first = refreshRotatingToken(db, ref, presented, endpoint.provider());
    await vi.waitFor(() => expect(endpoint.asked).toHaveLength(1));
    const other = refreshRotatingToken(db, { id: ref.id, userId: otherUserId }, presented, endpoint.provider());
    endpoint.asked[0].answer(NEW_PAIR);
    expect(await first).toEqual({ token: "access-new" });
    // Its own refresh, which cannot open a row sealed to the owner.
    expect(await other).toEqual({ failure: { kind: "transient", reason: "unexpected" } });
    expect(endpoint.asked).toHaveLength(1);
  });

  it("a caller that arrives after a refresh settled starts a new one", async () => {
    const [{ ref, presented }] = await connections(1);
    endpoint.answerWith = INVALID_GRANT;
    await refreshRotatingToken(db, ref, presented, endpoint.provider());
    await refreshRotatingToken(db, ref, presented, endpoint.provider());
    expect(endpoint.asked).toHaveLength(2);
  });

  it("12 connections at once, the endpoint hung: four in progress, the rest wait in memory in order, and one that waits past the bound is answered timeout", async () => {
    const conns = await connections(12);
    // Both waits are long enough for every look below to be taken inside
    // them on a busy machine: the eight in line must still be in line when
    // the first place comes free, and the four in progress must still be
    // held when they are answered.
    providerBoundMs = 20_000;
    const slotWaitMs = 3_000;
    limits.slotWaitMs = slotWaitMs;
    const started = Date.now();
    const calls = conns.map((c) => refreshRotatingToken(db, c.ref, c.presented, endpoint.provider()));
    // Waits for the places to be taken, not for a length of time.
    await vi.waitFor(() => expect(endpoint.asked.length).toBeGreaterThanOrEqual(4), { timeout: 10_000, interval: 10 });
    // And it stays there while the endpoint is held: at no look has a fifth
    // request arrived or a fifth connection been taken.
    const looks: Array<{ asked: number; transactionsOpen: number }> = [];
    for (let look = 0; look < 10; look++) {
      looks.push({ asked: endpoint.asked.length, transactionsOpen: await openTransactions() });
      await sleep(20);
    }
    expect(looks).toEqual(Array.from({ length: 10 }, () => ({ asked: 4, transactionsOpen: 4 })));

    // The first four hold a connection and have asked; eight hold nothing.
    expect({
      asked: endpoint.asked.map((a) => a.refreshToken).sort(),
      transactionsOpen: await openTransactions(),
      providerBoundsTheUnrelatedQueryWaited: Math.round((await unrelatedQueryMs()) / providerBoundMs),
    }).toEqual({
      asked: conns
        .slice(0, 4)
        .map((c) => c.presented)
        .sort(),
      transactionsOpen: 4,
      providerBoundsTheUnrelatedQueryWaited: 0,
    });

    // A place comes free: the first in line takes it, and nobody else.
    endpoint.asked.find((a) => a.refreshToken === conns[0].presented)!.answer(NEW_PAIR);
    expect(await calls[0]).toEqual({ token: "access-new" });
    await vi.waitFor(() => expect(endpoint.asked).toHaveLength(5), { timeout: 10_000, interval: 10 });
    expect(endpoint.asked[4].refreshToken).toBe(conns[4].presented);

    // The seven still in line pass the bound: answered timeout, never
    // having asked the endpoint or held a connection.
    const waitedOut = await Promise.all(calls.slice(5));
    const waitedMs = Date.now() - started;
    expect(waitedOut.filter(isTimeout)).toHaveLength(7);
    // Not before the wait bound, give or take the clock's rounding (a timer
    // never fires early, so a busy machine cannot break this); and a ceiling
    // only, the provider's bound, which nothing here reached.
    expect(waitedMs).toBeGreaterThanOrEqual(slotWaitMs - 50);
    expect(waitedMs).toBeLessThan(providerBoundMs);
    expect(endpoint.asked).toHaveLength(5);
    expect(await openTransactions()).toBe(4);

    // The four in progress are answered, and every place is free again:
    // four more start at once.
    for (const request of endpoint.asked) request.answer(NEW_PAIR);
    expect(await Promise.all(calls.slice(1, 5))).toEqual(Array.from({ length: 4 }, () => ({ token: "access-new" })));
    const again = conns.slice(5, 9).map((c) => refreshRotatingToken(db, c.ref, c.presented, endpoint.provider()));
    await vi.waitFor(() => expect(endpoint.asked).toHaveLength(9), { timeout: 10_000, interval: 10 });
    for (const request of endpoint.asked.slice(5)) request.answer(NEW_PAIR);
    expect(await Promise.all(again)).toEqual(Array.from({ length: 4 }, () => ({ token: "access-new" })));
  });

  it("a refresh that fails on the database mid-way is cleared, gives back its place, and the next call starts fresh", async () => {
    const conns = await connections(5);
    const { ref, presented } = conns[0];
    let failures = 4;
    const failing = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "transaction" && failures > 0) {
          failures -= 1;
          return async () => {
            throw new Error("the connection was lost");
          };
        }
        return Reflect.get(target, property, receiver);
      },
    }) as Database;
    // As many failures as there are places: a place that was not given back
    // would leave none for what follows.
    for (const c of conns.slice(1)) {
      expect(await refreshRotatingToken(failing, c.ref, c.presented, endpoint.provider())).toEqual({
        failure: { kind: "transient", reason: "unexpected" },
      });
    }
    expect(endpoint.asked).toHaveLength(0);

    endpoint.answerWith = NEW_PAIR;
    expect(await refreshRotatingToken(failing, ref, presented, endpoint.provider())).toEqual({ token: "access-new" });
    expect(endpoint.asked).toHaveLength(1);
    // And the connections that failed are not left with a refresh in progress.
    expect(await refreshRotatingToken(db, conns[1].ref, conns[1].presented, endpoint.provider())).toEqual({
      token: "access-new",
    });
  });

  it("the row held by another process: the refresh ends as the transient timeout within the bound, asks nothing, and writes nothing", async () => {
    const [{ ref, presented }] = await connections(1);
    const before = await storedTokens(db, { id: ref.id });
    limits.lockTimeoutMs = 400;
    const holder = holdRow(ref.id);
    await holder.locked;
    try {
      const started = Date.now();
      const outcome = await refreshRotatingToken(db, ref, presented, endpoint.provider());
      const waitedMs = Date.now() - started;
      expect(outcome).toEqual({ failure: { kind: "transient", reason: "timeout" } });
      expect(waitedMs).toBeGreaterThanOrEqual(350);
      expect(waitedMs).toBeLessThan(2_000);
      expect(endpoint.asked).toHaveLength(0);
      // Nothing of the refresh is left holding a connection.
      expect(await openTransactions()).toBe(1);
    } finally {
      await holder.release();
    }
    expect(await storedTokens(db, { id: ref.id })).toEqual(before);
    // The row is free again, and so is the connection's place.
    endpoint.answerWith = NEW_PAIR;
    expect(await refreshRotatingToken(db, ref, presented, endpoint.provider())).toEqual({ token: "access-new" });
  });

  it("the row taken by another process before a refusal is checked again: transient within the bound, never a dead grant", async () => {
    const [{ ref, presented }] = await connections(1);
    limits.lockTimeoutMs = 400;
    // The other process queues on the row while the refresh holds it, so it
    // is next to hold it, ahead of the second look a refusal takes.
    let holder: ReturnType<typeof holdRow> | null = null;
    endpoint.answerWith = INVALID_GRANT;
    endpoint.onAsked = async () => {
      holder = holdRow(ref.id);
      await untilQueuedOnTheRow();
    };
    try {
      const outcome = await refreshRotatingToken(db, ref, presented, endpoint.provider());
      expect(outcome).toEqual({ failure: { kind: "transient", reason: "timeout" } });
      expect(endpoint.asked).toHaveLength(1);
    } finally {
      await holder!.release();
    }
  });
});
