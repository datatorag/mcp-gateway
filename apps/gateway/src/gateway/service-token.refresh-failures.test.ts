/**
 * SCRUM-190 + SCRUM-164 on real Postgres: a refused refresh is recorded on its
 * connection, the count decides when a grant is dead, a reconnect clears it,
 * and session starts land per default account for the shape alert.
 *
 * Real Postgres because the record is an UPDATE ... count + 1 and the alert
 * is a join over four tables: a stub would agree with whatever the SQL does.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const capture = vi.fn();
vi.mock("../lib/posthog-server", () => ({ getPosthog: () => ({ capture }) }));
vi.mock("@/lib/google-revoke", () => ({ revokeGoogleToken: vi.fn(async () => true) }));

import { and, eq } from "drizzle-orm";
import {
  connectedAccounts,
  mcpSessionStarts,
  serviceConnections,
  usageEvents,
  type Database,
} from "@datatorag-mcp/db";
import { getTestDb, stopTestDb, insertTestUser, isDockerAvailable } from "../test-utils/db";
import { upsertServiceAccount } from "./connected-accounts";
import { resolveServiceToken } from "./service-token";
import { loadConnectionsView } from "./connections-view";
import { BUILT_IN_TOOLS } from "./mcp-server";
import { quietConnections, recordSessionStart } from "./session-starts";
import { runDailyRollup } from "./usage/rollup";

const TOKEN_URLS: Record<string, string> = {
  "google-workspace": "https://oauth2.googleapis.com/token",
  atlassian: "https://auth.atlassian.com/oauth/token",
  notion: "https://api.notion.com/v1/oauth/token",
};
const ACCOUNT = "person@example.com";

/** What the provider's token endpoint answers next: a response, or a throw. */
type Answer = { status: number; body: unknown } | "throw";

describe.skipIf(!isDockerAvailable())("SCRUM-190: refresh failures are recorded (real db)", () => {
  let db: Database;
  let answers: Answer[] = [];
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);
  afterAll(async () => {
    await stopTestDb();
  });

  beforeEach(() => {
    capture.mockClear();
    process.env.GOOGLE_GWS_CLIENT_ID = "g-cid";
    process.env.GOOGLE_GWS_CLIENT_SECRET = "g-secret";
    process.env.ATLASSIAN_CLIENT_ID = "a-cid";
    process.env.ATLASSIAN_CLIENT_SECRET = "a-secret";
    process.env.NOTION_OAUTH_CLIENT_ID = "n-cid";
    process.env.NOTION_OAUTH_CLIENT_SECRET = "n-secret";
    answers = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        if (!Object.values(TOKEN_URLS).includes(String(url))) return realFetch(url, init);
        const next = answers.shift();
        if (!next) throw new Error(`unexpected token request to ${String(url)}`);
        if (next === "throw") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
        return new Response(typeof next.body === "string" ? next.body : JSON.stringify(next.body), {
          status: next.status,
        });
      })
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...savedEnv };
  });

  /** A connected account whose access token has expired, so the next
   * resolve refreshes. */
  async function connected(service: string): Promise<{ userId: string; connId: string }> {
    const userId = await insertTestUser(db);
    await upsertServiceAccount(
      db,
      userId,
      service,
      ACCOUNT,
      { access_token: "access-1", refresh_token: "refresh-1" },
      null,
      new Date(Date.now() - 60_000),
      service === "notion" ? { externalAccountId: "ws-a", label: "Acme" } : {}
    );
    const [row] = await db
      .select({ id: serviceConnections.id })
      .from(serviceConnections)
      .where(eq(serviceConnections.userId, userId));
    // Notion stores no expiry; set one so its refresh runs.
    await db
      .update(serviceConnections)
      .set({ tokenExpiresAt: new Date(Date.now() - 60_000) })
      .where(eq(serviceConnections.id, row.id));
    return { userId, connId: row.id };
  }

  async function health(connId: string) {
    const [row] = await db
      .select({
        at: serviceConnections.lastRefreshAt,
        error: serviceConnections.lastRefreshError,
        count: serviceConnections.refreshPermanentFailures,
      })
      .from(serviceConnections)
      .where(eq(serviceConnections.id, connId));
    return row;
  }

  async function expire(connId: string) {
    await db
      .update(serviceConnections)
      .set({ tokenExpiresAt: new Date(Date.now() - 60_000) })
      .where(eq(serviceConnections.id, connId));
  }

  const INVALID_GRANT: Answer = { status: 400, body: { error: "invalid_grant", error_description: "revoked" } };
  /** Atlassian's documented answer for a dead refresh token. */
  const ATLASSIAN_INVALID_GRANT: Answer = {
    status: 403,
    body: { error: "invalid_grant", error_description: "Unknown or invalid refresh token." },
  };
  /** The other answer Atlassian gives for a dead refresh token. */
  const ATLASSIAN_DEAD_AS_CLIENT: Answer = {
    status: 400,
    body: { error: "unauthorized_client", error_description: "refresh_token is invalid" },
  };
  const ATLASSIAN_GRANT_REFUSALS: Array<[string, Answer]> = [
    ["the documented 403 invalid_grant", ATLASSIAN_INVALID_GRANT],
    ["unauthorized_client naming the refresh token", ATLASSIAN_DEAD_AS_CLIENT],
  ];
  /** A dead grant, in the shape each provider answers it. */
  const deadGrant = (service: string): Answer => (service === "atlassian" ? ATLASSIAN_INVALID_GRANT : INVALID_GRANT);
  const ok = (service: string): Answer => ({
    status: 200,
    body: { access_token: `access-new-${service}`, refresh_token: "refresh-2", expires_in: 3600 },
  });

  for (const service of ["google-workspace", "atlassian", "notion"]) {
    describe(service, () => {
      it("a dead grant records invalid_grant, counts one, and returns the failure", async () => {
        const { userId, connId } = await connected(service);
        answers = [deadGrant(service)];
        const r = await resolveServiceToken(db, userId, service);
        expect(r).toMatchObject({ refreshFailed: true, service, accountEmail: ACCOUNT, grantRefused: true });
        expect(r).not.toHaveProperty("token");
        const h = await health(connId);
        expect(h.error).toBe("invalid_grant");
        expect(h.count).toBe(1);
        expect(h.at).toBeInstanceOf(Date);
      });

      it.each([
        ["a 429", { status: 429, body: {} } as Answer, "http_429"],
        ["a 500", { status: 500, body: "oops" } as Answer, "http_5xx"],
        ["a thrown fetch", "throw" as Answer, "network"],
      ])("%s records its reason and leaves the count alone", async (_name, answer, reason) => {
        const { userId, connId } = await connected(service);
        answers = [deadGrant(service), answer];
        await resolveServiceToken(db, userId, service);
        await expire(connId);
        const r = await resolveServiceToken(db, userId, service);
        // One permanent failure then a transient one: dead for no provider.
        expect(r).toMatchObject({ refreshFailed: true, reconnectNeeded: false, grantRefused: false });
        expect(await health(connId)).toMatchObject({ error: reason, count: 1 });
      });

      it("a success after failures resets all three", async () => {
        const { userId, connId } = await connected(service);
        answers = [deadGrant(service), ok(service)];
        await resolveServiceToken(db, userId, service);
        await expire(connId);
        expect(await resolveServiceToken(db, userId, service)).toMatchObject({ token: `access-new-${service}` });
        const h = await health(connId);
        expect(h).toMatchObject({ error: null, count: 0 });
        expect(h.at).toBeInstanceOf(Date);
      });

      it("missing client credentials records nothing", async () => {
        const { userId, connId } = await connected(service);
        const prefix = { "google-workspace": "GOOGLE_GWS", atlassian: "ATLASSIAN", notion: "NOTION_OAUTH" }[service]!;
        delete process.env[`${prefix}_CLIENT_ID`];
        expect(await resolveServiceToken(db, userId, service)).toBeNull();
        expect(await health(connId)).toEqual({ at: null, error: null, count: 0 });
      });
    });
  }

  describe("Atlassian's own answers for a dead refresh token", () => {
    it.each(ATLASSIAN_GRANT_REFUSALS)("%s records invalid_grant, counts one, and is a grant refusal", async (_name, refusal) => {
      const { userId, connId } = await connected("atlassian");
      answers = [refusal];
      const r = await resolveServiceToken(db, userId, "atlassian");
      expect(r).toMatchObject({ refreshFailed: true, service: "atlassian", reconnectNeeded: false, grantRefused: true });
      expect(await health(connId)).toMatchObject({ error: "invalid_grant", count: 1 });
    });

    it.each([
      ["no description", { error: "unauthorized_client" }],
      ["another description", { error: "unauthorized_client", error_description: "The client is not authorized." }],
    ])("unauthorized_client with %s stays a counted refusal of our client", async (_name, body) => {
      const { userId, connId } = await connected("atlassian");
      answers = [{ status: 400, body }];
      const r = await resolveServiceToken(db, userId, "atlassian");
      expect(r).toMatchObject({ refreshFailed: true, reconnectNeeded: false, grantRefused: false });
      expect(await health(connId)).toMatchObject({ error: "unauthorized_client", count: 1 });
    });

    it("a 403 access_denied stays unexpected and uncounted", async () => {
      const { userId, connId } = await connected("atlassian");
      answers = [{ status: 403, body: { error: "access_denied" } }];
      const r = await resolveServiceToken(db, userId, "atlassian");
      expect(r).toMatchObject({ refreshFailed: true, reconnectNeeded: false, grantRefused: false });
      expect(await health(connId)).toMatchObject({ error: "unexpected", count: 0 });
    });

    it("the same 403 invalid_grant from Google is still not understood", async () => {
      const { userId, connId } = await connected("google-workspace");
      answers = [ATLASSIAN_INVALID_GRANT];
      const r = await resolveServiceToken(db, userId, "google-workspace");
      expect(r).toMatchObject({ refreshFailed: true, reconnectNeeded: false, grantRefused: false });
      expect(await health(connId)).toMatchObject({ error: "unexpected", count: 0 });
    });
  });

  it("Notion: a refusal carried in `code` alone is recorded as the same refusal in `error` is", async () => {
    const inCode = await connected("notion");
    answers = [{ status: 400, body: { object: "error", status: 400, code: "invalid_grant", message: "Invalid refresh token." } }];
    const fromCode = await resolveServiceToken(db, inCode.userId, "notion");

    const inError = await connected("notion");
    answers = [{ status: 400, body: { error: "invalid_grant" } }];
    const fromError = await resolveServiceToken(db, inError.userId, "notion");

    expect(fromError).toMatchObject({ refreshFailed: true, service: "notion", reconnectNeeded: false, grantRefused: true });
    expect(fromCode).toEqual(fromError);
    expect(await health(inCode.connId)).toMatchObject({ error: "invalid_grant", count: 1 });
    expect(await health(inError.connId)).toMatchObject({ error: "invalid_grant", count: 1 });
  });

  describe("when a connection is dead", () => {
    it("Google: one invalid_grant is enough", async () => {
      const { userId } = await connected("google-workspace");
      answers = [INVALID_GRANT];
      expect(await resolveServiceToken(db, userId, "google-workspace")).toMatchObject({ reconnectNeeded: true });
    });

    it.each(ATLASSIAN_GRANT_REFUSALS)("Atlassian, %s: false on the first, true on the second", async (_name, refusal) => {
      const { userId, connId } = await connected("atlassian");
      answers = [refusal, refusal];
      expect(await resolveServiceToken(db, userId, "atlassian")).toMatchObject({ reconnectNeeded: false });
      await expire(connId);
      expect(await resolveServiceToken(db, userId, "atlassian")).toMatchObject({ reconnectNeeded: true });
    });

    it("a transient failure between two permanent ones does not reset the count", async () => {
      const { userId, connId } = await connected("atlassian");
      answers = [ATLASSIAN_INVALID_GRANT, { status: 503, body: {} }, ATLASSIAN_DEAD_AS_CLIENT];
      await resolveServiceToken(db, userId, "atlassian");
      await expire(connId);
      await resolveServiceToken(db, userId, "atlassian");
      await expire(connId);
      expect(await resolveServiceToken(db, userId, "atlassian")).toMatchObject({ reconnectNeeded: true });
      expect(await health(connId)).toMatchObject({ error: "invalid_grant", count: 2 });
    });

    it("a reconnect clears all three", async () => {
      const { userId, connId } = await connected("google-workspace");
      answers = [INVALID_GRANT];
      await resolveServiceToken(db, userId, "google-workspace");
      await upsertServiceAccount(
        db,
        userId,
        "google-workspace",
        ACCOUNT,
        { access_token: "access-9", refresh_token: "refresh-9" },
        null,
        new Date(Date.now() + 3600_000)
      );
      expect(await health(connId)).toEqual({ at: null, error: null, count: 0 });
    });
  });

  it("service_refresh_failed carries the reason, the kind, and the answer's shape, and no account email or token", async () => {
    const { userId } = await connected("google-workspace");
    answers = [INVALID_GRANT];
    await resolveServiceToken(db, userId, "google-workspace");
    await vi.waitFor(() => expect(capture).toHaveBeenCalled());
    const [event] = capture.mock.calls[0];
    expect(event).toMatchObject({
      distinctId: userId,
      event: "service_refresh_failed",
      properties: {
        service: "google-workspace",
        reason: "invalid_grant",
        kind: "permanent",
        consecutive_permanent: 1,
        reconnect_needed: true,
        // The fixture's description, redacted and capped like any other.
        http_status: 400,
        provider_error: "invalid_grant",
        error_description: "revoked",
      },
    });
    const text = JSON.stringify(event);
    expect(text).not.toContain(ACCOUNT);
    expect(text).not.toContain("refresh-1");
    expect(text).not.toContain("access-1");
  });

  describe("service_refresh_failed carries the shape of the provider's answer", () => {
    /** The one event a refused refresh sends. */
    async function eventFor(answer: Answer, service = "atlassian") {
      const { userId, connId } = await connected(service);
      answers = [answer];
      await resolveServiceToken(db, userId, service);
      // By user: an earlier test's capture is not awaited and may land late.
      const mine = () => capture.mock.calls.map((c) => c[0]).filter((e) => e.distinctId === userId);
      await vi.waitFor(() => expect(mine()).toHaveLength(1));
      const [event] = mine();
      expect(event.event).toBe("service_refresh_failed");
      return { event, properties: event.properties as Record<string, unknown>, connId };
    }

    it("the status, the error code, and the description, beside the properties it always had", async () => {
      const { properties } = await eventFor(ATLASSIAN_INVALID_GRANT);
      expect(properties).toMatchObject({
        service: "atlassian",
        reason: "invalid_grant",
        kind: "permanent",
        consecutive_permanent: 1,
        reconnect_needed: false,
        http_status: 403,
        provider_error: "invalid_grant",
        error_description: "Unknown or invalid refresh token.",
      });
    });

    it("what Atlassian said stays readable when the refusal is stored as invalid_grant", async () => {
      const { properties } = await eventFor(ATLASSIAN_DEAD_AS_CLIENT);
      expect(properties).toMatchObject({
        reason: "invalid_grant",
        kind: "permanent",
        http_status: 400,
        provider_error: "unauthorized_client",
        error_description: "refresh_token is invalid",
      });
    });

    describe.each(["google-workspace", "atlassian", "notion"])("%s", (service) => {
      it("a refusal carries its status, error code, and description", async () => {
        const { properties } = await eventFor(INVALID_GRANT, service);
        expect(properties).toMatchObject({
          service,
          reason: "invalid_grant",
          http_status: 400,
          provider_error: "invalid_grant",
          error_description: "revoked",
        });
      });

      it("an answer classed unexpected still shows what the provider called it", async () => {
        const { properties } = await eventFor(
          { status: 403, body: { error: "access_denied", error_description: "Forbidden." } },
          service
        );
        expect(properties).toMatchObject({
          reason: "unexpected",
          kind: "transient",
          http_status: 403,
          provider_error: "access_denied",
          error_description: "Forbidden.",
        });
      });

      it("no response is a null status, with no error code and no description", async () => {
        const { properties } = await eventFor("throw", service);
        expect(properties).toMatchObject({
          reason: "network",
          kind: "transient",
          http_status: null,
          provider_error: null,
          error_description: null,
        });
      });

      it("a 200 with no access token carries its status and what the body called itself", async () => {
        const { properties } = await eventFor({ status: 200, body: { error: "slow_down", token_type: "bearer" } }, service);
        expect(properties).toMatchObject({
          reason: "unexpected",
          kind: "transient",
          http_status: 200,
          provider_error: "slow_down",
          error_description: null,
        });
      });
    });

    it("Notion's refusal in `code` shows its code", async () => {
      const { properties } = await eventFor(
        { status: 400, body: { object: "error", status: 400, code: "invalid_grant", message: "Invalid refresh token." } },
        "notion"
      );
      expect(properties).toMatchObject({
        reason: "invalid_grant",
        http_status: 400,
        provider_error: "invalid_grant",
        error_description: null,
      });
    });

    it("an error code out of a code's shape is not sent", async () => {
      // Assembled, so no credential-shaped literal sits in the source.
      const tokenShaped = ["rt", "0aB9".repeat(10)].join("_");
      const { event, properties } = await eventFor({ status: 400, body: { error: tokenShaped } });
      expect(properties).toMatchObject({ reason: "unexpected", http_status: 400, provider_error: null });
      expect(JSON.stringify(event)).not.toContain(tokenShaped);
    });

    it("an address and a token-shaped run in the description are redacted, and no token or body rides along", async () => {
      // Assembled, so no credential-shaped literal sits in the source.
      const tokenShaped = ["rt", "0aB9".repeat(10)].join("_");
      const { event, properties } = await eventFor({
        status: 403,
        body: {
          error: "invalid_grant",
          error_description: `Refresh token ${tokenShaped} for ${ACCOUNT} is invalid`,
          error_uri: "https://provider.example.test/errors/1",
        },
      });
      expect(properties.error_description).toBe("Refresh token [redacted-id] for [redacted-email] is invalid");
      const text = JSON.stringify(event);
      expect(text).not.toContain(tokenShaped);
      expect(text).not.toContain(ACCOUNT);
      expect(text).not.toContain("refresh-1");
      expect(text).not.toContain("access-1");
      expect(text).not.toContain("error_uri");
    });

    it("a long description is capped", async () => {
      const { properties } = await eventFor({
        status: 403,
        body: { error: "invalid_grant", error_description: `Unknown or invalid refresh token. ${"It was rotated. ".repeat(100)}` },
      });
      expect(properties.http_status).toBe(403);
      expect(properties.error_description).toHaveLength(120);
      expect(String(properties.error_description).startsWith("Unknown or invalid refresh token. It was rotated.")).toBe(true);
    });

    it("a description over 2,000 characters is sent as a marker, with nothing of its text", async () => {
      const { event, properties } = await eventFor({
        status: 403,
        body: { error: "invalid_grant", error_description: `Unknown or invalid refresh token. ${"It was rotated. ".repeat(200)}` },
      });
      expect(properties).toMatchObject({
        reason: "invalid_grant",
        http_status: 403,
        provider_error: "invalid_grant",
        error_description: "[too-long]",
      });
      expect(JSON.stringify(event)).not.toContain("rotated");
    });

    it("a refusal with no description has a null one", async () => {
      const { properties } = await eventFor({ status: 503, body: "oops" });
      expect(properties).toMatchObject({ reason: "http_5xx", http_status: 503, provider_error: null, error_description: null });
    });

    it("nothing of the answer reaches the row but the reason code", async () => {
      const { connId } = await eventFor(ATLASSIAN_DEAD_AS_CLIENT);
      const [row] = await db.select().from(serviceConnections).where(eq(serviceConnections.id, connId));
      expect(row.lastRefreshError).toBe("invalid_grant");
      const text = JSON.stringify(row);
      expect(text).not.toContain("refresh_token is invalid");
      expect(text).not.toContain("unauthorized_client");
    });
  });

  it("list_connected_accounts marks needs_reconnect only on a dead connection", async () => {
    const tool = BUILT_IN_TOOLS.find((t) => t.definition.name === "list_connected_accounts")!;
    const { userId } = await connected("google-workspace");
    const list = async () => {
      const res = (await tool.handler({}, { db, userId } as never)) as { content: Array<{ text: string }> };
      return JSON.parse(res.content[0].text)["google-workspace"][0];
    };
    expect(await list()).not.toHaveProperty("needs_reconnect");
    answers = [INVALID_GRANT];
    await resolveServiceToken(db, userId, "google-workspace");
    expect((await list()).needs_reconnect).toBe(true);
  });

  it("loadConnectionsView reports refresh health per row, from the same rule", async () => {
    const { userId } = await connected("atlassian");
    expect((await loadConnectionsView(db, userId)).accounts[0].refresh).toEqual({ needsReconnect: false, lastError: null });
    // Either of Atlassian's dead-grant answers reads as the one code the view
    // already carried.
    answers = [ATLASSIAN_DEAD_AS_CLIENT];
    await resolveServiceToken(db, userId, "atlassian");
    const view = await loadConnectionsView(db, userId);
    expect(view.accounts[0].refresh).toEqual({ needsReconnect: false, lastError: "invalid_grant" });
    // The raw columns do not ride along beside the finished answer.
    expect(view.accounts[0]).not.toHaveProperty("refreshPermanentFailures");
  });
});

describe.skipIf(!isDockerAvailable())("SCRUM-164: session starts and the shape alert (real db)", () => {
  let db: Database;
  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);
  afterAll(async () => {
    await stopTestDb();
  });

  async function account(userId: string, service: string, email: string) {
    await upsertServiceAccount(db, userId, service, email, { access_token: "a", refresh_token: "r" }, null, null);
    const [row] = await db
      .select({ id: connectedAccounts.id, isDefault: connectedAccounts.isDefault })
      .from(connectedAccounts)
      .where(and(eq(connectedAccounts.userId, userId), eq(connectedAccounts.accountEmail, email)));
    return row;
  }

  async function startsFor(userId: string) {
    return db
      .select({ accountId: mcpSessionStarts.connectedAccountId, clientName: mcpSessionStarts.clientName })
      .from(mcpSessionStarts)
      .where(eq(mcpSessionStarts.userId, userId));
  }

  it("an initialize writes one row per default account, and none for a non-default one", async () => {
    const userId = await insertTestUser(db);
    const google = await account(userId, "google-workspace", "a@example.com");
    const second = await account(userId, "google-workspace", "b@example.com");
    const atlassian = await account(userId, "atlassian", "a@example.com");
    expect(second.isDefault).toBe(false);
    await recordSessionStart(db, userId, "Claude\nCode‮");
    const rows = await startsFor(userId);
    expect(rows.map((r) => r.accountId).sort()).toEqual([google.id, atlassian.id].sort());
    expect(rows.every((r) => r.clientName === "Claude Code")).toBe(true);
  });

  it("a user with no connection writes no row", async () => {
    const userId = await insertTestUser(db);
    await recordSessionStart(db, userId, "Cursor");
    expect(await startsFor(userId)).toEqual([]);
  });

  it("a failed insert does not throw", async () => {
    const broken = { execute: async () => { throw new Error("db down"); } } as unknown as Database;
    await expect(recordSessionStart(broken, "u", "Claude")).resolves.toBeUndefined();
  });

  async function startedDaysAgo(userId: string, accountId: string, daysAgo: number[]) {
    for (const d of daysAgo) {
      await db.insert(mcpSessionStarts).values({
        userId,
        connectedAccountId: accountId,
        clientName: "Claude",
        startedAt: new Date(Date.now() - d * 24 * 3600_000 - 60_000),
      });
    }
  }

  it("the alert returns a default account with sessions on enough days and no tool call, and not one with a call", async () => {
    const quietUser = await insertTestUser(db);
    const quiet = await account(quietUser, "google-workspace", "quiet@example.com");
    await startedDaysAgo(quietUser, quiet.id, [0, 1, 2]);

    const busyUser = await insertTestUser(db);
    const busy = await account(busyUser, "google-workspace", "busy@example.com");
    await startedDaysAgo(busyUser, busy.id, [0, 1, 2]);
    await db.insert(usageEvents).values({
      userId: busyUser,
      toolName: "gws-mcp__gmail_list",
      connector: "google-workspace",
      accountEmail: "busy@example.com",
      status: "success",
      latencyMs: 10,
    } as never);

    const rows = await quietConnections(db, 3);
    const emails = rows.map((r) => r.accountEmail);
    expect(emails).toContain("quiet@example.com");
    expect(emails).not.toContain("busy@example.com");
    const row = rows.find((r) => r.accountEmail === "quiet@example.com")!;
    expect(row).toMatchObject({ userId: quietUser, connectorType: "google-workspace", sessions: 3, refreshPermanentFailures: 0 });
    // No token column is selected.
    expect(Object.keys(row).some((k) => /token/i.test(k))).toBe(false);
  });

  it("the rollup prunes session starts older than 90 days", async () => {
    const userId = await insertTestUser(db);
    const a = await account(userId, "atlassian", "old@example.com");
    await startedDaysAgo(userId, a.id, [91, 1]);
    await runDailyRollup(db);
    const left = await db
      .select({ at: mcpSessionStarts.startedAt })
      .from(mcpSessionStarts)
      .where(eq(mcpSessionStarts.userId, userId));
    expect(left).toHaveLength(1);
    expect(left[0].at.getTime()).toBeGreaterThan(Date.now() - 2 * 24 * 3600_000);
  });
});
