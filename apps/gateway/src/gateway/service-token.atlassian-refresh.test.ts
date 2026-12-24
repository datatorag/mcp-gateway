/**
 * Atlassian's refresh, under the rotating-token lock.
 *
 * Atlassian rotates refresh tokens: each refresh answers a new pair, and the
 * refresh token just presented stops working after a short leeway. Two tool
 * calls for one account that both find the access token expired would each
 * present the same refresh token. What Atlassian does with the second one
 * decides the damage, so the fake below answers it both ways:
 *
 * - refused: the token works once. The second caller is told the grant is
 *   refused, and a strike is recorded against a grant that is alive.
 * - leeway: the second caller gets a pair of its own, which replaces the
 *   first caller's. Whichever caller writes last decides what the row holds,
 *   and when that is the first caller, the row holds a refresh token
 *   Atlassian refuses an hour later.
 *
 * Driven through `resolveServiceToken` on an expired connection, the path
 * every tool call takes, so a strike is recorded exactly as a call records
 * it. Real Postgres, because the lock is the thing under test: a stub cannot
 * block one transaction behind another.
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

const capture = vi.fn();
vi.mock("../lib/posthog-server", () => ({ getPosthog: () => ({ capture }) }));
vi.mock("@/lib/google-revoke", () => ({ revokeGoogleToken: vi.fn(async () => true) }));

import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { eq, sql } from "drizzle-orm";
import { connectedAccounts, serviceConnections, type Database } from "@datatorag-mcp/db";
import { getTestDb, stopTestDb, insertTestUser, isDockerAvailable, testDbUrl } from "../test-utils/db";
import { upsertServiceAccount } from "./connected-accounts";
import { LOCKED_TOKEN_TIMEOUT_MS, resolveServiceToken } from "./service-token";
import { refreshAtlassianToken } from "./connectors/atlassian/tokens";
import { connectionDead } from "./refresh-failure";
import { MAX_REFRESH_FLIGHTS_PER_PROVIDER } from "./refresh-limits";
import { sealedColumns } from "./token-crypto";
import { storedTokens } from "../test-utils/stored-tokens";

const TOKEN_URL = "https://auth.atlassian.com/oauth/token";
const ACCOUNT = "person@example.test";

type Answer = { status: number; body: unknown };
/** Atlassian's documented answer for a dead refresh token. */
const INVALID_GRANT: Answer = {
  status: 403,
  body: { error: "invalid_grant", error_description: "Unknown or invalid refresh token." },
};
/** The other answer Atlassian gives for a dead refresh token. */
const DEAD_AS_CLIENT: Answer = {
  status: 400,
  body: { error: "unauthorized_client", error_description: "refresh_token is invalid" },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Atlassian's token endpoint under rotation. Pair n is access-n and
 * refresh-n; pair 1 is what the connect stored. Only the live pair's access
 * token works, and only its refresh token is taken, except that in `leeway`
 * the refresh token the live pair replaced is taken once more and answered
 * with another new pair, which becomes the live one.
 */
class FakeAtlassian {
  reuse: "refused" | "leeway" = "refused";
  issued = 1;
  live = 1;
  /** The refresh token the last rotation replaced: what a leeway still takes. */
  previous: string | null = null;
  requests: Array<{ method: string | undefined; headers: Array<[string, string]>; body: string; options: string[] }> = [];
  /** How long each request waits for its answer, by order of arrival; the
   * last entry serves every later arrival. An answer is decided on arrival. */
  delaysMs = [50];
  /** Runs before an answer, for tests that need something to happen while
   * the caller holds the row. */
  beforeAnswer: (() => Promise<void>) | null = null;
  /** Force an answer, bypassing the model. */
  force: Answer | null = null;
  /** Accept the request and never answer it, as a hung endpoint does. A
   * request carrying a signal ends when the signal does, as fetch's would. */
  neverAnswers = false;
  private hung: Array<(reason: unknown) => void> = [];

  honors(accessToken: string | null): boolean {
    return accessToken === `access-${this.live}`;
  }

  /** The leeway is over: only the live refresh token is taken from here on. */
  closeLeeway() {
    this.previous = null;
  }

  /** Let go of every request left unanswered. */
  hangUp() {
    for (const reject of this.hung.splice(0)) reject(new TypeError("fetch failed"));
  }

  private answerFor(presented: string): Answer {
    const current = presented === `refresh-${this.live}`;
    const inLeeway = this.reuse === "leeway" && presented === this.previous;
    if (!current && !inLeeway) return INVALID_GRANT;
    if (current) this.previous = presented;
    this.issued += 1;
    this.live = this.issued;
    return {
      status: 200,
      body: {
        access_token: `access-${this.live}`,
        refresh_token: `refresh-${this.live}`,
        expires_in: 3600,
        token_type: "Bearer",
      },
    };
  }

  async handle(init: RequestInit): Promise<Response> {
    const arrival = this.requests.length;
    const body = String(init.body);
    this.requests.push({
      method: init.method,
      headers: [...new Headers(init.headers).entries()],
      body,
      // Everything the request sets but its timeout, which is the one thing
      // the lock adds.
      options: Object.keys(init)
        .filter((key) => key !== "signal")
        .sort(),
    });
    if (this.neverAnswers) {
      return new Promise<Response>((_, reject) => {
        this.hung.push(reject);
        init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    }
    const answer = this.force ?? this.answerFor((JSON.parse(body) as { refresh_token: string }).refresh_token);
    await sleep(this.delaysMs[Math.min(arrival, this.delaysMs.length - 1)]);
    if (this.beforeAnswer) await this.beforeAnswer();
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  }
}

describe.skipIf(!isDockerAvailable())("refreshAtlassianToken", () => {
  let db: Database;
  let atlassian: FakeAtlassian;
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);
  afterAll(async () => {
    await stopTestDb();
  });

  beforeEach(() => {
    capture.mockClear();
    limits.slotWaitMs = null;
    limits.lockTimeoutMs = null;
    process.env.ATLASSIAN_CLIENT_ID = "atl-cid";
    process.env.ATLASSIAN_CLIENT_SECRET = "atl-secret";
    atlassian = new FakeAtlassian();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        if (String(url) === TOKEN_URL) return atlassian.handle(init ?? {});
        throw new Error(`unexpected fetch in test: ${String(url)}`);
      })
    );
  });
  afterEach(() => {
    atlassian.hangUp();
    vi.unstubAllGlobals();
    process.env = { ...savedEnv };
  });

  /** A connected Atlassian account holding pair 1, its access token already
   * expired, so the next resolve refreshes. */
  async function connected(tokens: { refresh_token?: string } = { refresh_token: "refresh-1" }) {
    const userId = await insertTestUser(db);
    await upsertServiceAccount(
      db,
      userId,
      "atlassian",
      ACCOUNT,
      { access_token: "access-1", ...tokens },
      null,
      new Date(Date.now() - 60_000)
    );
    const [row] = await db
      .select({ id: serviceConnections.id })
      .from(serviceConnections)
      .where(eq(serviceConnections.userId, userId));
    return { userId, connId: row.id };
  }

  async function stored(connId: string) {
    const [row] = await db
      .select({
        lastRefreshAt: serviceConnections.lastRefreshAt,
        lastRefreshError: serviceConnections.lastRefreshError,
        permanentFailures: serviceConnections.refreshPermanentFailures,
        updatedAt: serviceConnections.updatedAt,
      })
      .from(serviceConnections)
      .where(eq(serviceConnections.id, connId));
    return { ...(await storedTokens(db, { id: connId })), ...row };
  }

  async function expire(connId: string) {
    await db
      .update(serviceConnections)
      .set({ tokenExpiresAt: new Date(Date.now() - 60_000) })
      .where(eq(serviceConnections.id, connId));
  }

  const resolve = (userId: string) => resolveServiceToken(db, userId, "atlassian");
  type Resolved = Awaited<ReturnType<typeof resolve>>;
  const tokenOf = (r: Resolved): string | null => (r && "token" in r && typeof r.token === "string" ? r.token : null);

  /** The `service_refresh_failed` events sent for one user. */
  const failuresReported = (userId: string) =>
    capture.mock.calls
      .map((c) => c[0] as { distinctId: string; event: string; properties: Record<string, unknown> })
      .filter((e) => e.distinctId === userId && e.event === "service_refresh_failed");

  it("sends what it always sent, once, and stores the new pair, its expiry, and a clean refresh record", async () => {
    const { userId, connId } = await connected();
    const before = Date.now();
    expect(await resolve(userId)).toMatchObject({ token: "access-2", accountEmail: ACCOUNT });
    expect(atlassian.requests).toEqual([
      {
        method: "POST",
        headers: [["content-type", "application/json"]],
        // Byte for byte, in the order the fields have always gone.
        body: JSON.stringify({
          grant_type: "refresh_token",
          client_id: "atl-cid",
          client_secret: "atl-secret",
          refresh_token: "refresh-1",
        }),
        options: ["body", "headers", "method"],
      },
    ]);
    const row = await stored(connId);
    expect(row).toMatchObject({
      access: "access-2",
      refresh: "refresh-2",
      lastRefreshError: null,
      permanentFailures: 0,
    });
    expect(row.expires!.getTime()).toBeGreaterThanOrEqual(before + 3600_000);
    expect(row.expires!.getTime()).toBeLessThanOrEqual(Date.now() + 3600_000);
    expect(row.lastRefreshAt!.getTime()).toBeGreaterThanOrEqual(before);
    expect(row.updatedAt.getTime()).toBeGreaterThanOrEqual(before);
  });

  describe.each([
    // The refused caller is answered last, so its strike lands on the row
    // after the other caller's success and is not reset by it.
    { reuse: "refused" as const, delaysMs: [50, 250] },
    // The first caller is answered last, so the pair that was replaced is
    // the one left on the row.
    { reuse: "leeway" as const, delaysMs: [250, 150, 50] },
  ])("calls at once, a reused refresh token $reuse", ({ reuse, delaysMs }) => {
    /** What `callers` calls at once did to Atlassian, to the callers, and to
     * the row, and what the next refresh an hour later meets. */
    async function afterCallsAtOnce(callers: number) {
      atlassian.reuse = reuse;
      atlassian.delaysMs = delaysMs;
      const { userId, connId } = await connected();
      const results = await Promise.all(Array.from({ length: callers }, () => resolve(userId)));
      const row = await stored(connId);
      const seen = {
        timesTheRefreshTokenWasSent: atlassian.requests.length,
        callersHandedAWorkingToken: results.filter((r) => atlassian.honors(tokenOf(r))).length,
        callersToldTheRefreshFailed: results.filter((r) => r && "refreshFailed" in r).length,
        storedAccessTokenWorks: atlassian.honors(row.access),
        storedRefreshTokenIsTheLiveOne: row.refresh === `refresh-${atlassian.live}`,
        strikes: row.permanentFailures,
        lastRefreshError: row.lastRefreshError,
        dead: connectionDead("atlassian", {
          lastRefreshError: row.lastRefreshError,
          refreshPermanentFailures: row.permanentFailures,
        }),
      };
      atlassian.closeLeeway();
      await expire(connId);
      const next = await resolve(userId);
      return { ...seen, anHourLater: atlassian.honors(tokenOf(next)) ? "refreshed" : "refused" };
    }

    it.each([2, 3, 30])("%i calls send the refresh token once, all get the working token, and no strike is recorded", async (callers) => {
      expect(await afterCallsAtOnce(callers)).toEqual({
        timesTheRefreshTokenWasSent: 1,
        callersHandedAWorkingToken: callers,
        callersToldTheRefreshFailed: 0,
        storedAccessTokenWorks: true,
        storedRefreshTokenIsTheLiveOne: true,
        strikes: 0,
        lastRefreshError: null,
        dead: false,
        anHourLater: "refreshed",
      });
    });
  });

  it("a caller whose refresh token another call already rotated gets the stored token, and Atlassian is not asked", async () => {
    const { userId, connId } = await connected();
    expect(await refreshAtlassianToken(db, { id: connId, userId }, "refresh-1")).toEqual({ token: "access-2" });
    atlassian.requests = [];
    expect(await refreshAtlassianToken(db, { id: connId, userId }, "refresh-1")).toEqual({ token: "access-2" });
    expect(atlassian.requests).toHaveLength(0);
  });

  it("a refusal that arrives after a reconnect stored a new pair returns the stored token and records no strike", async () => {
    const { userId, connId } = await connected();
    // While the refresh waits on Atlassian, the user reconnects: the real
    // reconnect write, which takes no lock of its own. Under the refresh's
    // row lock it waits its turn; Atlassian meanwhile refuses the token this
    // caller presented.
    let reconnect: Promise<void> | null = null;
    let reconnectDone = false;
    atlassian.force = INVALID_GRANT;
    atlassian.beforeAnswer = async () => {
      reconnect = upsertServiceAccount(
        db,
        userId,
        "atlassian",
        ACCOUNT,
        { access_token: "access-reconnected", refresh_token: "refresh-reconnected" },
        null,
        new Date(Date.now() + 3600_000)
      ).then(() => {
        reconnectDone = true;
      });
      // Answer once the reconnect has written, or is queued on the row lock.
      for (let i = 0; i < 100 && !reconnectDone; i++) {
        const waiting = await db.execute(
          sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike 'update "service_connections"%'`
        );
        if ((waiting as unknown as Array<{ n: number }>)[0]?.n > 0) return;
        await sleep(20);
      }
      if (!reconnectDone) throw new Error("the reconnect neither finished nor queued on the lock");
    };

    const result = await resolve(userId);
    await reconnect;
    expect(result).toMatchObject({ token: "access-reconnected", accountEmail: ACCOUNT });
    expect(atlassian.requests).toHaveLength(1);
    // The row is the reconnect's, untouched: no strike, no reason, and no
    // refresh recorded against the new grant.
    expect(await stored(connId)).toMatchObject({
      access: "access-reconnected",
      refresh: "refresh-reconnected",
      lastRefreshAt: null,
      lastRefreshError: null,
      permanentFailures: 0,
    });
    await sleep(100);
    expect(failuresReported(userId)).toEqual([]);
  });

  it.each([
    ["the documented 403 invalid_grant", INVALID_GRANT, "invalid_grant", "Unknown or invalid refresh token."],
    ["unauthorized_client naming the refresh token", DEAD_AS_CLIENT, "unauthorized_client", "refresh_token is invalid"],
  ])(
    "a real refusal with nobody else rotating, %s: one strike as invalid_grant, and dead on the second",
    async (_name, refusal, providerError, description) => {
      const { userId, connId } = await connected();
      atlassian.force = refusal;

      expect(await resolve(userId)).toEqual({
        refreshFailed: true,
        service: "atlassian",
        accountEmail: ACCOUNT,
        reconnectNeeded: false,
        grantRefused: true,
      });
      expect(await stored(connId)).toMatchObject({
        access: "access-1",
        refresh: "refresh-1",
        lastRefreshError: "invalid_grant",
        permanentFailures: 1,
      });
      await vi.waitFor(() => expect(failuresReported(userId)).toHaveLength(1));
      expect(failuresReported(userId)[0].properties).toMatchObject({
        service: "atlassian",
        reason: "invalid_grant",
        kind: "permanent",
        consecutive_permanent: 1,
        reconnect_needed: false,
        http_status: refusal.status,
        provider_error: providerError,
        error_description: description,
      });

      expect(await resolve(userId)).toEqual({
        refreshFailed: true,
        service: "atlassian",
        accountEmail: ACCOUNT,
        reconnectNeeded: true,
        grantRefused: true,
      });
      expect(await stored(connId)).toMatchObject({
        access: "access-1",
        refresh: "refresh-1",
        lastRefreshError: "invalid_grant",
        permanentFailures: 2,
      });
      // One request per call: a refusal is never retried.
      expect(atlassian.requests).toHaveLength(2);
    }
  );

  it("an endpoint that never answers ends as the transient timeout, within the shared bound, and leaves the row free", async () => {
    const { userId, connId } = await connected();
    atlassian.neverAnswers = true;
    // The bound is ten seconds; the suite does not wait that long. The call
    // must ask for exactly the shared bound, which is cut short here.
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeouts = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms: number) => realTimeout(ms === LOCKED_TOKEN_TIMEOUT_MS ? 100 : ms));
    try {
      const outcome = await Promise.race([resolve(userId), sleep(3000).then(() => "still waiting" as const)]);
      expect(outcome).toEqual({
        refreshFailed: true,
        service: "atlassian",
        accountEmail: ACCOUNT,
        reconnectNeeded: false,
        grantRefused: false,
      });
      expect(timeouts).toHaveBeenCalledWith(LOCKED_TOKEN_TIMEOUT_MS);
      expect(LOCKED_TOKEN_TIMEOUT_MS).toBe(10_000);
    } finally {
      timeouts.mockRestore();
    }
    // Transient: recorded by its reason, and no strike.
    expect(await stored(connId)).toMatchObject({
      access: "access-1",
      refresh: "refresh-1",
      lastRefreshError: "timeout",
      permanentFailures: 0,
    });
    await vi.waitFor(() => expect(failuresReported(userId)).toHaveLength(1));
    expect(failuresReported(userId)[0].properties).toMatchObject({
      service: "atlassian",
      reason: "timeout",
      kind: "transient",
      consecutive_permanent: 0,
      reconnect_needed: false,
      http_status: null,
      provider_error: null,
      error_description: null,
    });
    // The lock went with the call: the next one refreshes.
    atlassian.neverAnswers = false;
    expect(await resolve(userId)).toMatchObject({ token: "access-2" });
  });

  describe("30 calls at once for one account", () => {
    /** What happened, in the order it happened: a provider bound running
     * out, and a caller being answered. */
    let order: Array<"the bound ran out" | "a caller was answered">;
    beforeEach(() => {
      order = [];
    });

    /** The bound on the provider call, cut short for a test. `started`
     * counts the provider calls that were put under it. Its listener is the
     * signal's first, so the bound running out is written down before the
     * request it ends is. */
    function shortProviderBound(ms: number) {
      const realTimeout = AbortSignal.timeout.bind(AbortSignal);
      const bound = { started: 0, restore: () => spy.mockRestore() };
      const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((asked: number) => {
        if (asked !== LOCKED_TOKEN_TIMEOUT_MS) return realTimeout(asked);
        bound.started += 1;
        const signal = realTimeout(ms);
        signal.addEventListener("abort", () => order.push("the bound ran out"));
        return signal;
      });
      return bound;
    }

    /** What 30 calls at once left: at Atlassian, with the callers, on the
     * row, and in analytics. */
    async function afterThirtyCalls() {
      const { userId, connId } = await connected();
      const started = Date.now();
      const results = await Promise.all(
        Array.from({ length: 30 }, () =>
          resolve(userId).then((result) => {
            order.push("a caller was answered");
            return result;
          })
        )
      );
      const elapsedMs = Date.now() - started;
      await vi.waitFor(() => expect(failuresReported(userId).length).toBeGreaterThan(0));
      await sleep(300);
      const row = await stored(connId);
      const told = (grantRefused: boolean, reconnectNeeded: boolean) =>
        results.filter(
          (r) => r && "refreshFailed" in r && r.grantRefused === grantRefused && r.reconnectNeeded === reconnectNeeded
        ).length;
      return {
        elapsedMs,
        seen: {
          timesTheRefreshTokenWasSent: atlassian.requests.length,
          strikes: row.permanentFailures,
          lastRefreshError: row.lastRefreshError,
          failuresReported: failuresReported(userId).length,
          callersToldTheGrantWasRefusedOnce: told(true, false),
          callersToldToReconnect: told(true, true),
          callersToldItDidNotAnswer: told(false, false),
        },
      };
    }

    it("Atlassian refusing the grant: asked once, one strike, one event, and every caller told the same first refusal", async () => {
      atlassian.force = INVALID_GRANT;
      expect((await afterThirtyCalls()).seen).toEqual({
        timesTheRefreshTokenWasSent: 1,
        strikes: 1,
        lastRefreshError: "invalid_grant",
        failuresReported: 1,
        callersToldTheGrantWasRefusedOnce: 30,
        callersToldToReconnect: 0,
        callersToldItDidNotAnswer: 0,
      });
    });

    it("Atlassian hung: asked once, every caller told it did not answer at one bound, recorded once with no strike", async () => {
      atlassian.neverAnswers = true;
      const bound = shortProviderBound(500);
      try {
        const { seen, elapsedMs } = await afterThirtyCalls();
        // "At one bound" is read from what happened, never from the clock,
        // which a busy machine stretches: one provider call was put under a
        // bound, that bound ran out once, and all thirty callers were
        // answered after it and by nothing else.
        expect({
          ...seen,
          providerCallsPutUnderABound: bound.started,
          whatHappenedInOrder: order,
        }).toEqual({
          timesTheRefreshTokenWasSent: 1,
          strikes: 0,
          lastRefreshError: "timeout",
          failuresReported: 1,
          callersToldTheGrantWasRefusedOnce: 0,
          callersToldToReconnect: 0,
          callersToldItDidNotAnswer: 30,
          providerCallsPutUnderABound: 1,
          whatHappenedInOrder: ["the bound ran out", ...Array.from({ length: 30 }, () => "a caller was answered")],
        });
        // A ceiling only, far above one bound and far below thirty in a row.
        expect(elapsedMs).toBeLessThan(10_000);
      } finally {
        bound.restore();
      }
    });
  });

  describe("a call that never reached Atlassian", () => {
    /** Told what a hung provider is told, with nothing put on the row and
     * nothing sent to analytics: Atlassian was not asked, so its answer is
     * not what failed. */
    async function expectNothingRecorded(userId: string, connId: string, result: Resolved) {
      expect(result).toEqual({
        refreshFailed: true,
        service: "atlassian",
        accountEmail: ACCOUNT,
        reconnectNeeded: false,
        grantRefused: false,
      });
      expect(await stored(connId)).toMatchObject({
        access: "access-1",
        refresh: "refresh-1",
        lastRefreshAt: null,
        lastRefreshError: null,
        permanentFailures: 0,
      });
      await sleep(150);
      expect(failuresReported(userId)).toEqual([]);
    }

    it("its row held by another process past the bound: the transient outcome, no strike, nothing recorded", async () => {
      const { userId, connId } = await connected();
      limits.lockTimeoutMs = 400;
      // The suite's own database, over a connection outside the pool.
      const holder = postgres(testDbUrl(), { max: 1 });
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      let gotLock!: () => void;
      const locked = new Promise<void>((r) => (gotLock = r));
      const held = holder.begin(async (tx) => {
        await tx.unsafe("select id from service_connections where id = $1 for update", [connId]);
        gotLock();
        await released;
      });
      await locked;
      try {
        const started = Date.now();
        const result = await resolve(userId);
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(atlassian.requests).toHaveLength(0);
        // Read while the row is still held: nothing waits on it to say so.
        await expectNothingRecorded(userId, connId, result);
      } finally {
        release();
        await held;
        await holder.end();
      }
      expect(await resolve(userId)).toMatchObject({ token: "access-2" });
    });

    it("no place free within the bound: the transient outcome, no strike, nothing recorded", async () => {
      // Other accounts fill every place one provider may hold, each waiting
      // on Atlassian.
      atlassian.neverAnswers = true;
      const others = await Promise.all(Array.from({ length: MAX_REFRESH_FLIGHTS_PER_PROVIDER }, () => connected()));
      const inProgress = others.map((o) => resolve(o.userId));
      await vi.waitFor(() => expect(atlassian.requests).toHaveLength(others.length));

      limits.slotWaitMs = 300;
      const { userId, connId } = await connected();
      const started = Date.now();
      const result = await resolve(userId);
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
      expect(atlassian.requests).toHaveLength(others.length);
      await expectNothingRecorded(userId, connId, result);

      atlassian.hangUp();
      await Promise.all(inProgress);
    });
  });

  describe("what the lock assumes about the row", () => {
    it("a connection with no account row refreshes the same way", async () => {
      const userId = await insertTestUser(db);
      const connId = randomUUID();
      await db.insert(serviceConnections).values({
        id: connId,
        userId,
        service: "atlassian",
        ...sealedColumns(
          "service_connections",
          { userId, rowId: connId },
          { accessToken: "access-1", refreshToken: "refresh-1" }
        ),
        tokenExpiresAt: new Date(Date.now() - 60_000),
      });
      expect(await resolve(userId)).toMatchObject({ token: "access-2", accountEmail: null });
      expect(await stored(connId)).toMatchObject({ access: "access-2", refresh: "refresh-2", permanentFailures: 0 });
    });

    it("a connection that holds no refresh token is never refreshed", async () => {
      const { userId, connId } = await connected({});
      expect(await resolve(userId)).toBeNull();
      expect(atlassian.requests).toHaveLength(0);
      expect(await stored(connId)).toMatchObject({ access: "access-1", refresh: null, lastRefreshError: null });
    });

    it("a row whose refresh token is gone by the time the caller holds it answers with the stored access token", async () => {
      const { userId, connId } = await connected({});
      expect(await refreshAtlassianToken(db, { id: connId, userId }, "refresh-1")).toEqual({ token: "access-1" });
      expect(atlassian.requests).toHaveLength(0);
    });

    it("a connection disconnected before the refresh holds its row sends nothing and is an unexpected, transient failure", async () => {
      const { userId, connId } = await connected();
      await db.delete(connectedAccounts).where(eq(connectedAccounts.serviceConnectionId, connId));
      await db.delete(serviceConnections).where(eq(serviceConnections.id, connId));
      expect(await refreshAtlassianToken(db, { id: connId, userId }, "refresh-1")).toEqual({
        failure: { kind: "transient", reason: "unexpected" },
      });
      expect(atlassian.requests).toHaveLength(0);
    });
  });
});
