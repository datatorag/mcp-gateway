/**
 * A refresh the provider refused, said truthfully through the real dispatch
 * (real Postgres, real token resolution, a stubbed provider token endpoint).
 *
 * A provider that refuses a refresh for good has answered. On the first
 * refusal for a provider other than Google the connection is not yet dead
 * (two strikes), so the call is answered with the stored-credential words and
 * a connect link, and carries no not-connected mark, so nothing pauses on one
 * strike. The second refusal, a provider that did not answer, and Google's
 * first refusal keep their words.
 *
 * Only analytics, Slack, the internal-email check and the provider's token
 * endpoint are stand-ins. The registry rows, the connection rows, the refresh
 * record, the dead rule, the connect link and the dispatch are the real ones.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { mcpServers, serviceConnections } from "@datatorag-mcp/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../test-utils/db";

const capture = vi.fn();
vi.mock("../lib/posthog-server", () => ({
  getPosthog: () => ({ capture, identify: vi.fn() }),
  shutdownPosthog: vi.fn(),
}));
vi.mock("../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../lib/brevo", () => ({ isInternalEmail: () => false }));
vi.mock("@/lib/google-revoke", () => ({ revokeGoogleToken: vi.fn(async () => true) }));

const { createMcpServer, refusedCredentialMessage } = await import("./mcp-server");
const { upsertServiceAccount } = await import("./connected-accounts");
const { resolveServiceToken } = await import("./service-token");
const { NOT_CONNECTED_META_KEY, notConnectedReasonFor } = await import("./not-connected");
const { callRecordOf } = await import("./skills/call-record");
const { classifyRun } = await import("./skills/run");
type ConnectionPool = import("./pool").ConnectionPool;

const dockerAvailable = isDockerAvailable();

const BASE = "https://gw.example.test";
const ACCOUNT = "person@example.com";
const TOKEN_URLS = ["https://oauth2.googleapis.com/token", "https://auth.atlassian.com/oauth/token"];
const ATLASSIAN_TOOL = "atlassian-mcp__jira_search";
const GOOGLE_TOOL = "gws-mcp__drive_search";

type Answer = { status: number; body: unknown };
const INVALID_GRANT: Answer = { status: 400, body: { error: "invalid_grant", error_description: "revoked" } };
const UNAVAILABLE: Answer = { status: 503, body: {} };

const pluginCall = vi.fn();
const poolMock = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;

function textOf(result: unknown): string {
  return ((result as { content: Array<{ text?: string }> }).content ?? []).map((c) => c.text).join(" ");
}

describe.skipIf(!dockerAvailable)("a refused refresh through the real dispatch (real Postgres)", () => {
  let db: Database;
  let answers: Answer[] = [];
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    db = await getTestDb();
    await db.insert(mcpServers).values([
      { slug: "atlassian-mcp", name: "Atlassian", containerPort: 40990, status: "active" },
      { slug: "gws-mcp", name: "Google Workspace", containerPort: 40991, status: "active" },
    ]);
  }, 120_000);
  afterAll(async () => {
    await stopTestDb();
  });

  beforeEach(() => {
    capture.mockClear();
    pluginCall.mockReset();
    process.env.GOOGLE_GWS_CLIENT_ID = "g-cid";
    process.env.GOOGLE_GWS_CLIENT_SECRET = "g-secret";
    process.env.ATLASSIAN_CLIENT_ID = "a-cid";
    process.env.ATLASSIAN_CLIENT_SECRET = "a-secret";
    answers = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        if (!TOKEN_URLS.includes(String(url))) return realFetch(url, init);
        const next = answers.shift();
        if (!next) throw new Error(`unexpected token request to ${String(url)}`);
        return new Response(JSON.stringify(next.body), { status: next.status });
      })
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...savedEnv };
  });

  /** A connected account whose access token has expired, so the next call
   * refreshes it. */
  async function connected(service: string): Promise<{ userId: string; connId: string }> {
    const userId = await insertTestUser(db);
    await upsertServiceAccount(
      db,
      userId,
      service,
      ACCOUNT,
      { access_token: "access-1", refresh_token: "refresh-1" },
      null,
      new Date(Date.now() - 60_000)
    );
    const [row] = await db
      .select({ id: serviceConnections.id })
      .from(serviceConnections)
      .where(eq(serviceConnections.userId, userId));
    return { userId, connId: row.id };
  }

  async function expire(connId: string) {
    await db
      .update(serviceConnections)
      .set({ tokenExpiresAt: new Date(Date.now() - 60_000) })
      .where(eq(serviceConnections.id, connId));
  }

  async function call(userId: string, name: string, opts: { surface?: "agent" } = {}) {
    const server = createMcpServer(
      userId,
      db,
      poolMock,
      opts.surface ? { surface: opts.surface, unattended: true } : { baseUrl: BASE }
    );
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    return client.callTool({ name, arguments: { query: "q" } });
  }

  async function usageRows(userId: string): Promise<number> {
    // The write is fire and forget; give it time to land before counting.
    await new Promise((r) => setTimeout(r, 300));
    const rows = await db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM usage_events WHERE user_id = ${userId}`
    );
    return rows[0].n;
  }

  it("Atlassian's first invalid_grant: the stored-credential words, a connect link, and no mark", async () => {
    const { userId } = await connected("atlassian");
    answers = [INVALID_GRANT];
    const result = await call(userId, ATLASSIAN_TOOL);

    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text.startsWith(refusedCredentialMessage("atlassian", ACCOUNT))).toBe(true);
    expect(text).toContain(
      "The stored Atlassian credential for person@example.com stopped working; it may have been revoked. Reconnect it."
    );
    expect(text).not.toContain("did not respond");
    expect(text).not.toContain("needs reconnecting");
    expect(text).toMatch(new RegExp(`Connect it here: ${BASE}/connect/[A-Za-z0-9_-]+$`));
    // The same structured fields the forced-refresh 401 path gives it.
    expect(result.structuredContent).toMatchObject({
      error: "not_connected",
      reason: "reconnect",
      provider: "atlassian",
      next: "connect",
    });
    // No mark: one strike pauses nothing.
    expect(result._meta?.[NOT_CONNECTED_META_KEY]).toBeUndefined();
    expect(pluginCall).not.toHaveBeenCalled();
  });

  it("Atlassian's second invalid_grant: needs reconnecting, with the mark (unchanged)", async () => {
    const { userId, connId } = await connected("atlassian");
    answers = [INVALID_GRANT, INVALID_GRANT];
    await call(userId, ATLASSIAN_TOOL);
    await expire(connId);
    const result = await call(userId, ATLASSIAN_TOOL);

    const text = textOf(result);
    expect(text).toContain(
      `Your Atlassian account ${ACCOUNT} needs reconnecting: Atlassian no longer accepts the access it granted.`
    );
    expect(text).toMatch(new RegExp(`Connect it here: ${BASE}/connect/`));
    expect(result._meta).toEqual({ [NOT_CONNECTED_META_KEY]: { service: "atlassian", reason: "reconnect" } });
  });

  it("a 503: did not respond, no link and no mark (unchanged)", async () => {
    const { userId } = await connected("atlassian");
    answers = [UNAVAILABLE];
    const result = await call(userId, ATLASSIAN_TOOL);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "Atlassian did not respond to a token refresh just now. Try the call again in a moment."
    );
    expect(result.structuredContent).toBeUndefined();
    expect(result._meta).toBeUndefined();
  });

  it("the first refusal is tracked exactly as a refresh that did not answer", async () => {
    const refused = await connected("atlassian");
    answers = [INVALID_GRANT];
    await call(refused.userId, ATLASSIAN_TOOL);
    const unanswered = await connected("atlassian");
    answers = [UNAVAILABLE];
    await call(unanswered.userId, ATLASSIAN_TOOL);

    expect(await usageRows(refused.userId)).toBe(await usageRows(unanswered.userId));
  });

  it("Google's first invalid_grant: needs reconnecting, with the mark (unchanged)", async () => {
    const { userId } = await connected("google-workspace");
    answers = [INVALID_GRANT];
    const result = await call(userId, GOOGLE_TOOL);

    const text = textOf(result);
    expect(text).toContain(
      `Your Google Workspace account ${ACCOUNT} needs reconnecting: Google Workspace no longer accepts the access it granted.`
    );
    expect(result._meta).toEqual({
      [NOT_CONNECTED_META_KEY]: { service: "google-workspace", reason: "reconnect" },
    });
  });

  it("a scheduled run's first refusal pauses nothing", async () => {
    const { userId, connId } = await connected("atlassian");
    // The resolution a scheduled run's call would get is not a not-connected
    // outcome.
    answers = [INVALID_GRANT];
    const resolution = await resolveServiceToken(db, userId, "atlassian");
    expect(resolution).toMatchObject({ refreshFailed: true, reconnectNeeded: false });
    expect(notConnectedReasonFor(resolution, false)).toBeNull();

    // And a call through a skill run's server (agent surface, unattended),
    // still on its first strike once the row is reset, reads as no pause.
    await db
      .update(serviceConnections)
      .set({ refreshPermanentFailures: 0, lastRefreshError: null })
      .where(eq(serviceConnections.id, connId));
    await expire(connId);
    answers = [INVALID_GRANT];
    const result = await call(userId, ATLASSIAN_TOOL, { surface: "agent" });
    expect(textOf(result)).toBe(refusedCredentialMessage("atlassian", ACCOUNT));
    const record = callRecordOf(ATLASSIAN_TOOL, { query: "q" }, result);
    expect(record.mark).toBeNull();
    const run = classifyRun({
      text: "",
      toolCalls: [
        {
          toolName: ATLASSIAN_TOOL,
          resultText: textOf(result),
          isError: record.isError,
          succeeded: record.succeeded,
          uses: record.uses,
          notConnected: record.mark,
        },
      ],
    });
    expect(run.status).not.toBe("reconnect");
  });
});
