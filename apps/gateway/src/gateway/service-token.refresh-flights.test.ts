/**
 * The locked refresh (`refreshRotatingToken`), for any provider: how many
 * database connections it may hold, and what callers at once are handed.
 *
 * A locked refresh holds a database connection for as long as its provider
 * takes, and the pool it comes from serves every request. So one connection
 * has one refresh in progress in a process and every caller meanwhile is
 * handed that refresh's outcome; only a few refreshes run at once, the rest
 * waiting in memory for a bounded time; and the wait for the row lock is
 * bounded too. One provider may not hold every place, so a provider that
 * hangs does not keep the others' refreshes waiting.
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

  /** Answer every request held so far, and every later one on arrival. */
  release(answer: Answer) {
    this.answerWith = answer;
    for (const request of this.asked) request.answer(answer);
  }

  provider(label = "test") {
    return { label, call: this.call, expiresAt: () => new Date(Date.now() + 3600_000) };
  }
}

const isTimeout = (o: RefreshOutcome) =>
  !!o && "failure" in o && o.failure.kind === "transient" && o.failure.reason === "timeout";

/** The places as the module counts them: how many are held, how many of
 * them by each provider, and whose callers wait, in arrival order. The
 * module keeps the count on `globalThis`; it is read here to be compared
 * with what the endpoints and the database saw. */
function places() {
  const flights = (globalThis as Record<symbol, unknown>)[Symbol.for("datatorag.service-token.refresh-flights")] as {
    inProgress: number;
    placesByProvider: Map<string, number>;
    waiting: Array<{ label: string }>;
  };
  return {
    inProgress: flights.inProgress,
    byProvider: Object.fromEntries(flights.placesByProvider),
    waiting: flights.waiting.map((waiter) => waiter.label),
  };
}
const NOTHING_HELD = { inProgress: 0, byProvider: {}, waiting: [] };

describe.skipIf(!isDockerAvailable())("refreshRotatingToken: callers at once", () => {
  let db: Database;
  /** A connection of the test's own, outside the pool under test. */
  let observer: ReturnType<typeof postgres>;
  let endpoint: HeldEndpoint;
  /** Every endpoint of the test in progress. */
  let endpoints: HeldEndpoint[];
  /** What the bound on the provider call is cut to; null leaves ten seconds. */
  let providerBoundMs: number | null;
  /** One more endpoint the test holds open, for a second provider. */
  const anotherEndpoint = () => {
    const another = new HeldEndpoint();
    endpoints.push(another);
    return another;
  };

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
    endpoints = [endpoint];
    providerBoundMs = null;
    limits.slotWaitMs = null;
    limits.lockTimeoutMs = null;
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) =>
      realTimeout(ms === LOCKED_TOKEN_TIMEOUT_MS && providerBoundMs !== null ? providerBoundMs : ms)
    );
  });
  afterEach(async () => {
    // Every test, by whatever path its refreshes ended, leaves no place held
    // and nobody waiting. What a test that failed part-way left held is
    // answered first, so it is not in the next test's places.
    try {
      await vi.waitFor(
        () => {
          for (const held of endpoints) held.release(NEW_PAIR);
          expect(places()).toEqual(NOTHING_HELD);
        },
        { timeout: 10_000, interval: 20 }
      );
    } finally {
      vi.restoreAllMocks();
    }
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

  it("the real bounds: four refreshes at once, three of one provider, fifteen seconds for a place, twelve for the row, ten for the provider", async () => {
    const real = await vi.importActual<typeof import("./refresh-limits")>("./refresh-limits");
    expect(real).toMatchObject({
      MAX_REFRESH_FLIGHTS: 4,
      MAX_REFRESH_FLIGHTS_PER_PROVIDER: 3,
      REFRESH_SLOT_WAIT_MS: 15_000,
      REFRESH_LOCK_TIMEOUT_MS: 12_000,
    });
    // One place always stays for the other providers.
    expect(real.MAX_REFRESH_FLIGHTS_PER_PROVIDER).toBe(real.MAX_REFRESH_FLIGHTS - 1);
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
    // Of two providers in turn: one provider alone may not hold all four.
    const providerOf = (i: number) => endpoint.provider(i % 2 ? "one" : "other");
    const calls = conns.map((c, i) => refreshRotatingToken(db, c.ref, c.presented, providerOf(i)));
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
    const again = conns.slice(5, 9).map((c, i) => refreshRotatingToken(db, c.ref, c.presented, providerOf(i)));
    await vi.waitFor(() => expect(endpoint.asked).toHaveLength(9), { timeout: 10_000, interval: 10 });
    for (const request of endpoint.asked.slice(5)) request.answer(NEW_PAIR);
    expect(await Promise.all(again)).toEqual(Array.from({ length: 4 }, () => ({ token: "access-new" })));
  });

  describe("one provider may not hold every place", () => {
    type Seeded = { ref: ConnectionRef; presented: string };
    /** A second provider's endpoint, beside `endpoint`, which is the first's. */
    let other: HeldEndpoint;
    beforeEach(() => {
      other = anotherEndpoint();
      // Long enough that nothing held here ends by its bound on a busy machine.
      providerBoundMs = 20_000;
    });

    /** Start a refresh of each connection, in order, as one provider's. */
    const refreshEach = (conns: Seeded[], at: HeldEndpoint, label: string) =>
      conns.map((c) => refreshRotatingToken(db, c.ref, c.presented, at.provider(label)));
    /** Answer the request an endpoint holds for one connection. */
    const answerTo = (at: HeldEndpoint, conn: Seeded, answer: Answer) =>
      at.asked.find((a) => a.refreshToken === conn.presented)!.answer(answer);
    /** Wait until each endpoint has been asked this many times in all: for
     * the requests to arrive, not for a length of time. */
    const untilAsked = (ofTheFirst: number, ofTheOther: number) =>
      vi.waitFor(
        () => expect({ first: endpoint.asked.length, other: other.asked.length }).toEqual({ first: ofTheFirst, other: ofTheOther }),
        { timeout: 10_000, interval: 10 }
      );
    const tokens = (count: number) => Array.from({ length: count }, () => ({ token: "access-new" }));
    /** Every place is free: three of one provider and one of another start
     * at once, which a count left behind for either would not allow. */
    async function expectEveryPlaceFree(fresh: Seeded[]) {
      const [first, second] = [anotherEndpoint(), anotherEndpoint()];
      const calls = [...refreshEach(fresh.slice(0, 3), first, "hung"), ...refreshEach(fresh.slice(3, 4), second, "healthy")];
      await vi.waitFor(
        () => expect({ first: first.asked.length, other: second.asked.length }).toEqual({ first: 3, other: 1 }),
        { timeout: 10_000, interval: 10 }
      );
      expect(places()).toEqual({ inProgress: 4, byProvider: { hung: 3, healthy: 1 }, waiting: [] });
      first.release(NEW_PAIR);
      second.release(NEW_PAIR);
      expect(await Promise.all(calls)).toEqual(tokens(4));
      expect(places()).toEqual(NOTHING_HELD);
    }

    it("one provider hung, another healthy: the healthy one is asked and answered at once, in the place the hung one may not take", async () => {
      const conns = await connections(7);
      other.answerWith = NEW_PAIR;
      /** What was held at the moment the healthy provider was asked. */
      let whenTheHealthyOneWasAsked: unknown = null;
      other.onAsked = async () => {
        whenTheHealthyOneWasAsked = { hungAsked: endpoint.asked.length, places: places() };
      };

      // Six connections of the hung provider: more than it may hold.
      const hung = refreshEach(conns.slice(0, 6), endpoint, "hung");
      await vi.waitFor(() => expect(endpoint.asked.length).toBeGreaterThanOrEqual(3), { timeout: 10_000, interval: 10 });

      const [healthy] = refreshEach(conns.slice(6), other, "healthy");
      // Waits for the request to arrive, not for a length of time.
      await vi.waitFor(
        () => expect(other.asked.length, "requests to the healthy provider while the hung one holds its places").toBe(1),
        { timeout: 10_000, interval: 10 }
      );
      expect(await healthy).toEqual({ token: "access-new" });
      expect(whenTheHealthyOneWasAsked).toEqual({
        hungAsked: 3,
        places: { inProgress: 4, byProvider: { hung: 3, healthy: 1 }, waiting: ["hung", "hung", "hung"] },
      });
      expect(await storedTokens(db, { id: conns[6].ref.id })).toMatchObject({ access: "access-new", refresh: "refresh-new" });

      // The hung provider is where it was: three asked and holding a
      // connection each, three in line, none of them answered.
      expect({ hungAsked: endpoint.asked.length, places: places(), transactionsOpen: await openTransactions() }).toEqual({
        hungAsked: 3,
        places: { inProgress: 3, byProvider: { hung: 3 }, waiting: ["hung", "hung", "hung"] },
        transactionsOpen: 3,
      });

      endpoint.release(NEW_PAIR);
      expect(await Promise.all(hung)).toEqual(tokens(6));
    });

    it("more of one provider than it may hold: three of it in progress at every look, also with a place free, and never five in all", async () => {
      const conns = await connections(10);
      const looks: Array<ReturnType<typeof places> & { transactionsOpen: number }> = [];
      const look = async (ofTheFirst: number, ofTheOther: number) => {
        await untilAsked(ofTheFirst, ofTheOther);
        looks.push({ ...places(), transactionsOpen: await openTransactions() });
      };

      // Eight of one provider and nothing else: a place stays free.
      const first = refreshEach(conns.slice(0, 8), endpoint, "hung");
      await look(3, 0);
      // Two of another: one takes the free place, one waits for any place.
      const second = refreshEach(conns.slice(8), other, "healthy");
      await look(3, 1);
      // The first provider's requests are answered one at a time, and its
      // next in line takes each place given back.
      for (let answered = 0; answered < 5; answered++) {
        endpoint.asked[answered].answer(NEW_PAIR);
        await look(4 + answered, 1);
      }
      // None of the first provider is left in line: the next place it gives
      // back goes to the other's caller.
      endpoint.asked[5].answer(NEW_PAIR);
      await look(8, 2);

      expect(looks[0]).toEqual({
        inProgress: 3,
        byProvider: { hung: 3 },
        waiting: ["hung", "hung", "hung", "hung", "hung"],
        transactionsOpen: 3,
      });
      expect(looks[1]).toEqual({
        inProgress: 4,
        byProvider: { hung: 3, healthy: 1 },
        waiting: ["hung", "hung", "hung", "hung", "hung", "healthy"],
        transactionsOpen: 4,
      });
      expect({
        ofTheFirstProvider: looks.map((l) => l.byProvider.hung),
        inAll: looks.map((l) => l.inProgress),
        transactionsOpen: looks.map((l) => l.transactionsOpen),
        inLine: looks.map((l) => l.waiting.length),
      }).toEqual({
        ofTheFirstProvider: [3, 3, 3, 3, 3, 3, 3, 2],
        inAll: [3, 4, 4, 4, 4, 4, 4, 4],
        transactionsOpen: [3, 4, 4, 4, 4, 4, 4, 4],
        inLine: [5, 6, 5, 4, 3, 2, 1, 0],
      });

      endpoint.release(NEW_PAIR);
      other.release(NEW_PAIR);
      expect(await Promise.all([...first, ...second])).toEqual(tokens(10));
    });

    it("a place given back goes to the first in line whose provider may take it, and the rest keep their order", async () => {
      const conns = await connections(8);
      // Three of the first provider and one of the other hold the places.
      const inProgress = [...refreshEach(conns.slice(0, 3), endpoint, "hung"), ...refreshEach(conns.slice(3, 4), other, "healthy")];
      // In line, in this order: two of the first, one of the other, one of the first.
      const inLine = [
        ...refreshEach(conns.slice(4, 6), endpoint, "hung"),
        ...refreshEach(conns.slice(6, 7), other, "healthy"),
        ...refreshEach(conns.slice(7), endpoint, "hung"),
      ];
      await untilAsked(3, 1);
      expect(places()).toEqual({
        inProgress: 4,
        byProvider: { hung: 3, healthy: 1 },
        waiting: ["hung", "hung", "healthy", "hung"],
      });

      // The other provider gives its place back. The first provider holds
      // all it may, so its two callers at the head are passed over.
      answerTo(other, conns[3], NEW_PAIR);
      await untilAsked(3, 2);
      expect(other.asked[1].refreshToken).toBe(conns[6].presented);
      expect(places()).toEqual({ inProgress: 4, byProvider: { hung: 3, healthy: 1 }, waiting: ["hung", "hung", "hung"] });

      // The first provider's places come back one at a time, and its callers
      // take them in the order they arrived.
      for (const [answered, next] of [[0, 4], [1, 5], [2, 7]]) {
        answerTo(endpoint, conns[answered], NEW_PAIR);
        await untilAsked(4 + answered, 2);
        expect(endpoint.asked[3 + answered].refreshToken).toBe(conns[next].presented);
      }
      expect(places()).toEqual({ inProgress: 4, byProvider: { hung: 3, healthy: 1 }, waiting: [] });

      endpoint.release(NEW_PAIR);
      other.release(NEW_PAIR);
      expect(await Promise.all([...inProgress, ...inLine])).toEqual(tokens(8));
    });

    it("nobody is left in line: once the endpoints answer, every caller is answered by its provider, by a refusal or a token, and every place is free", async () => {
      const conns = await connections(13);
      const first = refreshEach(conns.slice(0, 6), endpoint, "hung");
      const second = refreshEach(conns.slice(6, 9), other, "healthy");
      await untilAsked(3, 1);
      expect(places()).toEqual({
        inProgress: 4,
        byProvider: { hung: 3, healthy: 1 },
        waiting: ["hung", "hung", "hung", "healthy", "healthy"],
      });

      // One provider refuses every grant and the other answers with a pair,
      // so places come back by a failed refresh and by a successful one.
      endpoint.release(INVALID_GRANT);
      other.release(NEW_PAIR);
      const refused = { failure: { kind: "permanent", reason: "invalid_grant", answer: { status: 400, error: "invalid_grant", description: null } } };
      expect(await Promise.all(first)).toEqual(Array.from({ length: 6 }, () => refused));
      expect(await Promise.all(second)).toEqual(tokens(3));
      // Each was sent to its provider: none gave up in line.
      expect({ first: endpoint.asked.length, other: other.asked.length }).toEqual({ first: 6, other: 3 });
      expect({ places: places(), transactionsOpen: await openTransactions() }).toEqual({ places: NOTHING_HELD, transactionsOpen: 0 });

      await expectEveryPlaceFree(conns.slice(9));
    });

    it("callers that give up waiting leave the count as it was: the places held stay held, and come back once", async () => {
      const conns = await connections(11);
      limits.slotWaitMs = 300;
      // Three and one in progress; two of the first provider and one of the
      // other in line, and nothing gives a place back before they give up.
      const first = refreshEach(conns.slice(0, 5), endpoint, "hung");
      const second = refreshEach(conns.slice(5, 7), other, "healthy");
      const gaveUp = await Promise.all([first[3], first[4], second[1]]);
      expect(gaveUp.filter(isTimeout)).toHaveLength(3);

      await untilAsked(3, 1);
      expect({ places: places(), transactionsOpen: await openTransactions() }).toEqual({
        places: { inProgress: 4, byProvider: { hung: 3, healthy: 1 }, waiting: [] },
        transactionsOpen: 4,
      });

      endpoint.release(NEW_PAIR);
      other.release(NEW_PAIR);
      expect(await Promise.all([...first.slice(0, 3), second[0]])).toEqual(tokens(4));
      // The three that gave up never asked.
      expect({ first: endpoint.asked.length, other: other.asked.length }).toEqual({ first: 3, other: 1 });
      expect(places()).toEqual(NOTHING_HELD);

      limits.slotWaitMs = null;
      await expectEveryPlaceFree(conns.slice(7));
    });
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
