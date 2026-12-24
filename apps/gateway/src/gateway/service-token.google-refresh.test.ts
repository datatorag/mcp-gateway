/**
 * Google's refresh under load and at the edge of a token's life, driven
 * through `resolveServiceToken`, the path every tool call takes: callers at
 * once share one request and one record, a silent endpoint is given up on,
 * a token is replaced shortly before it expires, and a reconnect whose
 * answer has no refresh token keeps the stored one. What is sent and what is
 * stored from an ordinary answer is pinned in
 * `service-token.refresh-contract.test.ts`.
 *
 * Real Postgres, because what is under test is what reaches the row.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const capture = vi.fn();
vi.mock("../lib/posthog-server", () => ({ getPosthog: () => ({ capture }) }));
vi.mock("@/lib/google-revoke", () => ({ revokeGoogleToken: vi.fn(async () => true) }));

import { eq } from "drizzle-orm";
import { serviceConnections, type Database } from "@datatorag-mcp/db";
import { getTestDb, stopTestDb, insertTestUser, isDockerAvailable } from "../test-utils/db";
import { storedTokens } from "../test-utils/stored-tokens";
import { upsertServiceAccount } from "./connected-accounts";
import { MAX_REFRESH_FLIGHTS } from "./refresh-limits";
import {
  EARLY_REFRESH_WAIT_MS,
  LOCKED_TOKEN_TIMEOUT_MS,
  REFRESH_JOIN_MAX_MS,
  refreshRotatingToken,
  resolveServiceToken,
  shareRefresh,
  type RefreshOutcome,
} from "./service-token";

const GOOGLE = "google-workspace";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const NEW_TOKEN = { status: 200, body: { access_token: "access-2", expires_in: 3600 } };
const INVALID_GRANT = { status: 400, body: { error: "invalid_grant" } };
type Answer = { status: number; body: unknown };

describe.skipIf(!isDockerAvailable())("Google's refresh", () => {
  let db: Database;
  const savedEnv = { ...process.env };
  /** One entry per request to the token endpoint. */
  let asked: Array<{ answer: (a: Answer) => void; signal: AbortSignal | null }>;
  /** Answer every request at once with this, instead of holding it. */
  let answerWith: Answer | null;

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);
  afterAll(async () => {
    await stopTestDb();
  });
  beforeEach(() => {
    capture.mockClear();
    process.env.GOOGLE_GWS_CLIENT_ID = "gws-cid";
    process.env.GOOGLE_GWS_CLIENT_SECRET = "gws-secret";
    asked = [];
    answerWith = null;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string | URL, init?: RequestInit) => {
        if (String(url) !== TOKEN_URL) throw new Error(`unexpected fetch: ${String(url)}`);
        return new Promise<Response>((resolve, reject) => {
          const answer = (a: Answer) => resolve(new Response(JSON.stringify(a.body), { status: a.status }));
          const signal = init?.signal ?? null;
          asked.push({ answer, signal });
          signal?.addEventListener("abort", () => reject(signal.reason));
          if (answerWith) answer(answerWith);
        });
      })
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    process.env = { ...savedEnv };
  });

  /** A Google account whose access token has `msLeft` to live. */
  async function connected(msLeft: number, refreshToken: string | undefined = "refresh-1") {
    const userId = await insertTestUser(db);
    await connect(userId, { access_token: "access-1", refresh_token: refreshToken }, msLeft);
    return userId;
  }
  const connect = (userId: string, tokens: { access_token: string; refresh_token?: string }, msLeft: number) =>
    upsertServiceAccount(db, userId, GOOGLE, "owner@example.com", tokens, null, new Date(Date.now() + msLeft));

  async function health(userId: string) {
    const [row] = await db
      .select({ error: serviceConnections.lastRefreshError, count: serviceConnections.refreshPermanentFailures })
      .from(serviceConnections)
      .where(eq(serviceConnections.userId, userId));
    return row;
  }
  const refreshFailedEvents = () => capture.mock.calls.filter(([e]) => e.event === "service_refresh_failed");

  describe("callers at once", () => {
    it("ask Google once, and every caller holds the new token", async () => {
      const userId = await connected(-1000);
      const calls = Array.from({ length: 5 }, () => resolveServiceToken(db, userId, GOOGLE));
      await vi.waitFor(() => expect(asked.length).toBeGreaterThan(0));
      await new Promise((r) => setTimeout(r, 200));
      for (const request of asked) request.answer(NEW_TOKEN);
      const resolved = await Promise.all(calls);
      expect(asked).toHaveLength(1);
      expect(resolved.map((r) => r && r.token)).toEqual(Array.from({ length: 5 }, () => "access-2"));
    });

    it("record one refusal between them, with one event", async () => {
      const userId = await connected(-1000);
      const calls = Array.from({ length: 5 }, () => resolveServiceToken(db, userId, GOOGLE));
      await vi.waitFor(() => expect(asked.length).toBeGreaterThan(0));
      await new Promise((r) => setTimeout(r, 200));
      for (const request of asked) request.answer(INVALID_GRANT);
      const resolved = await Promise.all(calls);
      for (const r of resolved) expect(r).toMatchObject({ refreshFailed: true, reconnectNeeded: true });
      expect(await health(userId)).toEqual({ error: "invalid_grant", count: 1 });
      await vi.waitFor(() => expect(refreshFailedEvents().length).toBeGreaterThan(0));
      await new Promise((r) => setTimeout(r, 100));
      expect(refreshFailedEvents()).toHaveLength(1);
    });

    it("a caller that arrives after a refresh settled asks again", async () => {
      const userId = await connected(-1000);
      answerWith = { status: 503, body: {} };
      await resolveServiceToken(db, userId, GOOGLE);
      await resolveServiceToken(db, userId, GOOGLE);
      expect(asked).toHaveLength(2);
    });
  });

  // A place is for a refresh that holds a database connection while its
  // provider answers. Google's holds none.
  describe("takes none of the places the locked refreshes share", () => {
    /** A locked refresh of a connection of its own, answered by `call`. */
    async function lockedRefresh(call: () => Promise<Response>, label = "Example") {
      const userId = await connected(3600_000);
      const [{ id }] = await db
        .select({ id: serviceConnections.id })
        .from(serviceConnections)
        .where(eq(serviceConnections.userId, userId));
      return refreshRotatingToken(db, { id, userId }, "refresh-1", { label, call, expiresAt: () => null });
    }
    const newPair = () =>
      new Response(JSON.stringify({ access_token: "locked-2", refresh_token: "locked-refresh-2" }), { status: 200 });

    it("so a hung Google endpoint leaves them all for the others", async () => {
      const count = MAX_REFRESH_FLIGHTS + 1;
      const users = await Promise.all(Array.from({ length: count }, () => connected(-1000)));
      const calls = users.map((userId) => resolveServiceToken(db, userId, GOOGLE));
      try {
        await vi.waitFor(() => expect(asked).toHaveLength(count), { timeout: 5_000 });
        expect(await lockedRefresh(async () => newPair())).toEqual({ token: "locked-2" });
      } finally {
        answerWith = NEW_TOKEN;
        for (const request of asked) request.answer(NEW_TOKEN);
        await Promise.all(calls);
      }
    });

    it("so Google is asked while the others hold them all", async () => {
      let holding = 0;
      // Every held call waits on this, so one that arrives late ends too.
      let release = () => {};
      const released = new Promise<void>((resolve) => (release = resolve));
      const hold = async () => {
        holding += 1;
        await released;
        return newPair();
      };
      // Two providers share the places, so neither needs all of them.
      const locked = Array.from({ length: MAX_REFRESH_FLIGHTS }, (_, i) =>
        lockedRefresh(hold, i % 2 === 0 ? "Example" : "Another")
      );
      try {
        await vi.waitFor(() => expect(holding).toBe(MAX_REFRESH_FLIGHTS), { timeout: 5_000 });
        const userId = await connected(-1000);
        answerWith = NEW_TOKEN;
        const google = resolveServiceToken(db, userId, GOOGLE);
        await vi.waitFor(() => expect(asked).toHaveLength(1), { timeout: 5_000 });
        expect(await google).toMatchObject({ token: "access-2" });
      } finally {
        release();
        await Promise.all(locked);
      }
    });
  });

  it("a token endpoint that never answers is given up on, as the transient timeout", async () => {
    const userId = await connected(-1000);
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => realTimeout(ms === LOCKED_TOKEN_TIMEOUT_MS ? 100 : ms));
    const call = resolveServiceToken(db, userId, GOOGLE);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    // Without a signal nothing would end the wait, so look before awaiting.
    expect(asked[0].signal).not.toBeNull();
    expect(await call).toMatchObject({ refreshFailed: true, reconnectNeeded: false, grantRefused: false });
    expect(timeout).toHaveBeenCalledWith(LOCKED_TOKEN_TIMEOUT_MS);
    expect(await health(userId)).toEqual({ error: "timeout", count: 0 });
  });

  describe("a token close to its expiry", () => {
    it("is replaced before the call when it has under a minute left", async () => {
      answerWith = NEW_TOKEN;
      const userId = await connected(30_000);
      expect(await resolveServiceToken(db, userId, GOOGLE)).toMatchObject({ token: "access-2" });
    });

    it("is used as it is when it has longer", async () => {
      const userId = await connected(90_000);
      expect(await resolveServiceToken(db, userId, GOOGLE)).toMatchObject({ token: "access-1" });
      expect(asked).toHaveLength(0);
    });

    it.each([
      ["Google does not answer usefully", { status: 503, body: {} }],
      ["Google refuses the grant", INVALID_GRANT],
    ])("still serves the call while it is live when %s", async (_name, answer) => {
      answerWith = answer;
      const userId = await connected(30_000);
      expect(await resolveServiceToken(db, userId, GOOGLE)).toMatchObject({
        token: "access-1",
        accountEmail: "owner@example.com",
      });
      expect(asked).toHaveLength(1);
      expect((await health(userId)).error).not.toBeNull();
    });

    it("serves the call after a short wait when Google is slow, and keeps the answer that comes later", async () => {
      const userId = await connected(50_000);
      const started = Date.now();
      expect(await resolveServiceToken(db, userId, GOOGLE)).toMatchObject({ token: "access-1" });
      const waitedMs = Date.now() - started;
      expect(waitedMs).toBeGreaterThanOrEqual(EARLY_REFRESH_WAIT_MS - 50);
      expect(waitedMs).toBeLessThan(LOCKED_TOKEN_TIMEOUT_MS / 2);
      asked[0].answer(NEW_TOKEN);
      await vi.waitFor(async () => expect((await storedTokens(db, { userId })).access).toBe("access-2"));
      expect(await resolveServiceToken(db, userId, GOOGLE)).toMatchObject({ token: "access-2" });
      expect(asked).toHaveLength(1);
    });

    it("records a refusal that comes after the call was served", async () => {
      const userId = await connected(50_000);
      expect(await resolveServiceToken(db, userId, GOOGLE)).toMatchObject({ token: "access-1" });
      asked[0].answer(INVALID_GRANT);
      await vi.waitFor(async () => expect(await health(userId)).toEqual({ error: "invalid_grant", count: 1 }));
    });

    it("waits for the refresh when the token expires during the short wait", async () => {
      const userId = await connected(500);
      const call = resolveServiceToken(db, userId, GOOGLE);
      await new Promise((r) => setTimeout(r, EARLY_REFRESH_WAIT_MS + 200));
      asked[0].answer(NEW_TOKEN);
      expect(await call).toMatchObject({ token: "access-2" });
    });

    it("still serves the call while it is live when there is no refresh token to use", async () => {
      const userId = await insertTestUser(db);
      await connect(userId, { access_token: "access-1" }, 30_000);
      expect(await resolveServiceToken(db, userId, GOOGLE)).toMatchObject({ token: "access-1" });
      expect(asked).toHaveLength(0);
    });

    it("is not served after the provider refused it, however long it has left", async () => {
      answerWith = { status: 503, body: {} };
      const userId = await connected(30_000);
      expect(await resolveServiceToken(db, userId, GOOGLE, undefined, { forceRefresh: true })).toMatchObject({
        refreshFailed: true,
      });
    });

    it("is not served once it has expired", async () => {
      answerWith = { status: 503, body: {} };
      const userId = await connected(-1000);
      expect(await resolveServiceToken(db, userId, GOOGLE)).toMatchObject({ refreshFailed: true });
    });
  });

  describe("a reconnect", () => {
    it("whose answer has no refresh token keeps the stored one", async () => {
      const userId = await connected(-1000);
      await connect(userId, { access_token: "access-3" }, 3600_000);
      expect(await storedTokens(db, { userId })).toMatchObject({ access: "access-3", refresh: "refresh-1" });
    });

    it("does not keep a refresh token the provider has refused", async () => {
      answerWith = INVALID_GRANT;
      const userId = await connected(-1000);
      await resolveServiceToken(db, userId, GOOGLE);
      await connect(userId, { access_token: "access-3" }, 3600_000);
      expect(await storedTokens(db, { userId })).toMatchObject({ access: "access-3", refresh: null });
    });

    it("that keeps the refresh token is still seen by a refresh whose grant was refused meanwhile", async () => {
      const userId = await connected(-1000);
      const [{ id }] = await db
        .select({ id: serviceConnections.id })
        .from(serviceConnections)
        .where(eq(serviceConnections.userId, userId));
      let reconnect: Promise<void> | undefined;
      const outcome = await refreshRotatingToken(db, { id, userId }, "refresh-1", {
        label: "Example",
        // The refresh holds the row here, so the reconnect queues behind it.
        call: async () => {
          reconnect = connect(userId, { access_token: "access-3" }, 3600_000);
          await new Promise((r) => setTimeout(r, 300));
          return new Response(JSON.stringify(INVALID_GRANT.body), { status: 400 });
        },
        expiresAt: () => null,
      });
      await reconnect;
      expect(outcome).toEqual({ token: "access-3" });
    });

    it("whose answer has one replaces it", async () => {
      const userId = await connected(-1000);
      await connect(userId, { access_token: "access-3", refresh_token: "refresh-3" }, 3600_000);
      expect(await storedTokens(db, { userId })).toMatchObject({ access: "access-3", refresh: "refresh-3" });
    });
  });

  describe("an error inside a locked refresh is logged by name", () => {
    const provider = {
      label: "Example",
      call: async () => new Response(JSON.stringify(NEW_TOKEN.body), { status: 200 }),
      expiresAt: () => null,
    };
    async function row(userId: string) {
      const [r] = await db
        .select({ id: serviceConnections.id })
        .from(serviceConnections)
        .where(eq(serviceConnections.userId, userId));
      return r.id;
    }

    it("a stored token that does not open, with its fixed message", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const id = await row(await connected(-1000));
      // Sealed to its owner, so another user's binding cannot open it.
      const stranger = await insertTestUser(db);
      expect(await refreshRotatingToken(db, { id, userId: stranger }, "refresh-1", provider)).toEqual({
        failure: { kind: "transient", reason: "unexpected" },
      });
      const lines = warn.mock.calls.map((c) => c.join(" "));
      expect(lines).toContainEqual(expect.stringMatching(/Example refresh failed: TokenOpenError: service_connections\.\w+ could not be opened/));
    });

    it("any other error, without its message", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const userId = await connected(-1000);
      const id = await row(userId);
      const broken = {
        transaction: async () => {
          throw new RangeError("words that may name a host");
        },
      } as unknown as Database;
      await refreshRotatingToken(broken, { id, userId }, "refresh-1", provider);
      const lines = warn.mock.calls.map((c) => c.join(" "));
      expect(lines).toContainEqual(expect.stringContaining("Example refresh failed: RangeError"));
      expect(lines.join("\n")).not.toContain("words that may name a host");
    });
  });
});

describe("a refresh that never ends", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops being joined after a bound, so a later caller starts one of its own", async () => {
    vi.useFakeTimers();
    const conn = { id: "conn-stuck", userId: "user-1" };
    const stuck = vi.fn(() => new Promise<RefreshOutcome>(() => {}));
    void shareRefresh(conn, stuck);
    vi.advanceTimersByTime(REFRESH_JOIN_MAX_MS - 1);
    void shareRefresh(conn, stuck);
    expect(stuck).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    const next = vi.fn(async (): Promise<RefreshOutcome> => ({ token: "fresh" }));
    expect(await shareRefresh(conn, next)).toEqual({ token: "fresh" });
    expect(next).toHaveBeenCalledTimes(1);
  });
});
