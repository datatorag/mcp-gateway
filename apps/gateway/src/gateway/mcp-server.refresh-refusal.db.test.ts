/**
 * A refresh the provider refused, said truthfully through the real dispatch
 * (real Postgres, real token resolution, a stubbed provider token endpoint).
 *
 * A provider that refuses the user's GRANT has answered. On the first such
 * refusal for a provider other than Google the connection is not yet dead
 * (two strikes), so the call is answered with the stored-credential words and
 * a connect link in the text, with no connect prompt and no not-connected
 * mark: one strike informs, it neither pauses a schedule nor pushes a consent
 * flow. A refusal of our own client (invalid_client, unauthorized_client), an
 * unclassified answer, a provider that did not answer, the second refusal and
 * Google's first refusal all keep their words.
 *
 * Each provider is answered in its own shapes. Google refuses a dead grant
 * with a 400 `invalid_grant`. Atlassian answers a dead refresh token in two
 * ways: a 403 `invalid_grant`, and `unauthorized_client` with a description
 * saying the refresh token is invalid. Both are refusals of the user's grant.
 *
 * Only analytics, Slack, the internal-email check, the one-shot plugin call
 * and the provider's token endpoint are stand-ins. The registry rows, the
 * connection rows, the refresh record, the dead rule, the connect link and
 * the dispatch are the real ones.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { mcpServers, serviceConnections, tools } from "@datatorag-mcp/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../test-utils/db";

const capture = vi.fn();
vi.mock("../lib/posthog-server", () => ({
  getPosthog: () => ({ capture, identify: vi.fn() }),
  shutdownPosthog: vi.fn(),
}));
vi.mock("../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../lib/brevo", () => ({ isInternalEmail: () => false }));
vi.mock("@/lib/google-revoke", () => ({ revokeGoogleToken: vi.fn(async () => true) }));
// What a service-mapped call reaches once it has a token: the one-shot
// plugin client. Everything else in the module is the real one.
const callPluginToolOnce = vi.fn();
vi.mock("./user-tools", async (orig) => ({
  ...(await orig<typeof import("./user-tools")>()),
  callPluginToolOnce: (...a: unknown[]) => callPluginToolOnce(...a),
}));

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
const CLIENT_NAME = "test-client";
const TOKEN_URLS = [
  "https://oauth2.googleapis.com/token",
  "https://auth.atlassian.com/oauth/token",
  "https://api.notion.com/v1/oauth/token",
];
const ATLASSIAN_TOOL = "atlassian-mcp__jira_search";
const GOOGLE_TOOL = "gws-mcp__drive_search";
const NOTION_TOOL = "notion-mcp__notion_search";

type Answer = { status: number; body: unknown };
const GOOGLE_INVALID_GRANT: Answer = { status: 400, body: { error: "invalid_grant", error_description: "revoked" } };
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
/** Atlassian's two answers for a dead refresh token, by name. */
const ATLASSIAN_GRANT_REFUSALS: Array<[string, Answer]> = [
  ["the documented 403 invalid_grant", ATLASSIAN_INVALID_GRANT],
  ["unauthorized_client naming the refresh token", ATLASSIAN_DEAD_AS_CLIENT],
];
const INVALID_CLIENT: Answer = { status: 401, body: { error: "invalid_client" } };
const UNAUTHORIZED_CLIENT: Answer = { status: 400, body: { error: "unauthorized_client" } };
const UNAUTHORIZED_CLIENT_DESCRIBED: Answer = {
  status: 400,
  body: { error: "unauthorized_client", error_description: "The client is not authorized." },
};
/** The near miss: the refresh token named as a grant type our client may not
 * use, which no reconnect fixes. */
const UNAUTHORIZED_GRANT_TYPE: Answer = {
  status: 400,
  body: { error: "unauthorized_client", error_description: "Grant type 'refresh_token' not allowed for the client." },
};
/** Atlassian's documented shape from a provider that is not Atlassian, where
 * only the generic rule reads it. */
const NOTION_INVALID_GRANT_AS_403: Answer = {
  status: 403,
  body: { error: "invalid_grant", error_description: "Invalid refresh token." },
};
const UNCLASSIFIED: Answer = { status: 403, body: { error: "access_denied" } };
const UNAVAILABLE: Answer = { status: 503, body: {} };
const OK: Answer = { status: 200, body: { access_token: "access-new", refresh_token: "refresh-2", expires_in: 3600 } };

const poolMock = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;

function textOf(result: unknown): string {
  return ((result as { content: Array<{ text?: string }> }).content ?? []).map((c) => c.text).join(" ");
}

/** The transient words, exactly as main answers them. */
const didNotRespond = (name: string) =>
  `${name} did not respond to a token refresh just now. Try the call again in a moment.`;

describe.skipIf(!dockerAvailable)("a refused refresh through the real dispatch (real Postgres)", () => {
  let db: Database;
  let answers: Answer[] = [];
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    db = await getTestDb();
    const servers = await db
      .insert(mcpServers)
      .values([
        { slug: "atlassian-mcp", name: "Atlassian", containerPort: 40990, status: "active" },
        { slug: "gws-mcp", name: "Google Workspace", containerPort: 40991, status: "active" },
        { slug: "notion-mcp", name: "Notion", containerPort: 40992, status: "active" },
      ])
      .returning({ id: mcpServers.id, slug: mcpServers.slug });
    // Each tool called below has its registry row: a plugin tool is called
    // only while the registry holds one, and a refresh happens after that.
    await db.insert(tools).values(
      [ATLASSIAN_TOOL, GOOGLE_TOOL, NOTION_TOOL].map((namespacedName) => {
        const [slug, name] = namespacedName.split("__");
        return { mcpServerId: servers.find((s) => s.slug === slug)!.id, name, namespacedName };
      })
    );
  }, 120_000);
  afterAll(async () => {
    await stopTestDb();
  });

  beforeEach(() => {
    capture.mockClear();
    callPluginToolOnce.mockReset();
    callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "plugin answered" }] });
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
      new Date(Date.now() - 60_000),
      service === "notion" ? { externalAccountId: "workspace-a", label: "Workspace A" } : {}
    );
    const [row] = await db
      .select({ id: serviceConnections.id })
      .from(serviceConnections)
      .where(eq(serviceConnections.userId, userId));
    // Notion stores no expiry; set one so its refresh runs.
    await expire(row.id);
    return { userId, connId: row.id };
  }

  async function expire(connId: string) {
    await db
      .update(serviceConnections)
      .set({ tokenExpiresAt: new Date(Date.now() - 60_000) })
      .where(eq(serviceConnections.id, connId));
  }

  async function strikes(connId: string) {
    const [row] = await db
      .select({ error: serviceConnections.lastRefreshError, count: serviceConnections.refreshPermanentFailures })
      .from(serviceConnections)
      .where(eq(serviceConnections.id, connId));
    return row;
  }

  /** One call on a fresh session. The MCP client declares URL elicitation,
   * so any connect prompt the gateway sends is recorded in `prompts`. */
  async function call(userId: string, name: string, opts: { surface?: "agent" } = {}) {
    const prompts: unknown[] = [];
    const server = createMcpServer(
      userId,
      db,
      poolMock,
      opts.surface ? { surface: opts.surface, unattended: true } : { baseUrl: BASE }
    );
    const client = new Client({ name: CLIENT_NAME, version: "0.0.0" }, { capabilities: { elicitation: { url: {} } } });
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      prompts.push(req.params);
      return { action: "decline" };
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    const result = await client.callTool({ name, arguments: { query: "q" } });
    // A prompt is sent without being awaited; let it arrive before reading.
    await new Promise((r) => setTimeout(r, 50));
    await client.close();
    return { result, prompts };
  }

  const eventsNamed = (event: string) => capture.mock.calls.map((c) => c[0]).filter((e) => e.event === event);

  /** Everything this user's call left in usage_events, once a fire-and-forget
   * write has had time to land. */
  async function usageRows(userId: string) {
    await new Promise((r) => setTimeout(r, 300));
    return db.execute(sql`SELECT tool_name, status, connector FROM usage_events WHERE user_id = ${userId}`);
  }

  /** Main's answer for a refusal it does not call dead: the transient words
   * alone, no link, no structured content, no mark, no prompt, no plugin. */
  function expectMainTransientAnswer(out: { result: Awaited<ReturnType<Client["callTool"]>>; prompts: unknown[] }, name: string) {
    // First: the call was refused, never dispatched.
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(out.result.isError).toBe(true);
    expect(textOf(out.result)).toBe(didNotRespond(name));
    expect(out.result.structuredContent).toBeUndefined();
    expect(out.result._meta).toBeUndefined();
    expect(out.prompts).toEqual([]);
  }

  describe("a first refusal of the user's grant, not yet dead", () => {
    const firstStrike = "the stored-credential words, a connect link in the text, no prompt, no mark, no plugin";
    it.each(ATLASSIAN_GRANT_REFUSALS)(`Atlassian, %s: ${firstStrike}`, async (_name, refusal) => {
      const { userId, connId } = await connected("atlassian");
      answers = [refusal];
      const { result, prompts } = await call(userId, ATLASSIAN_TOOL);

      // First: the call was refused, never dispatched.
      expect(callPluginToolOnce).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      const text = textOf(result);
      expect(text).toMatch(
        new RegExp(
          `^The stored Atlassian credential for person@example\\.com stopped working; it may have been revoked\\. Reconnect it\\. Connect it here: ${BASE}/connect/[A-Za-z0-9_-]+$`
        )
      );
      expect(text.startsWith(refusedCredentialMessage("atlassian", ACCOUNT))).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: "not_connected",
        reason: "reconnect",
        provider: "atlassian",
        next: "connect",
      });
      expect(result._meta?.[NOT_CONNECTED_META_KEY]).toBeUndefined();
      // One strike informs; it does not push a consent flow.
      expect(prompts).toEqual([]);
      // The link was issued, as a link in the result, not as a prompt.
      expect(eventsNamed("connect_link_issued")).toEqual([
        {
          distinctId: userId,
          event: "connect_link_issued",
          properties: { provider: "atlassian", path: "tool_result", client_name: CLIENT_NAME },
        },
      ]);
      // One strike, counted, under the reason every reader already knows.
      const [row] = await db
        .select({ error: serviceConnections.lastRefreshError, count: serviceConnections.refreshPermanentFailures })
        .from(serviceConnections)
        .where(eq(serviceConnections.id, connId));
      expect(row).toEqual({ error: "invalid_grant", count: 1 });
    });

    it("tracked exactly as a 503: no usage row, no tool_call event, one service_refresh_failed", async () => {
      const refused = await connected("atlassian");
      answers = [ATLASSIAN_INVALID_GRANT];
      await call(refused.userId, ATLASSIAN_TOOL);
      expect(await usageRows(refused.userId)).toEqual([]);
      expect(eventsNamed("tool_call")).toEqual([]);
      expect(eventsNamed("service_refresh_failed").map((e) => e.properties)).toEqual([
        expect.objectContaining({
          service: "atlassian",
          reason: "invalid_grant",
          kind: "permanent",
          consecutive_permanent: 1,
          reconnect_needed: false,
          http_status: 403,
          provider_error: "invalid_grant",
          error_description: "Unknown or invalid refresh token.",
        }),
      ]);

      capture.mockClear();
      const refusedAsClient = await connected("atlassian");
      answers = [ATLASSIAN_DEAD_AS_CLIENT];
      await call(refusedAsClient.userId, ATLASSIAN_TOOL);
      expect(await usageRows(refusedAsClient.userId)).toEqual([]);
      expect(eventsNamed("tool_call")).toEqual([]);
      // What Atlassian said stays readable on the event: its status, its own
      // error code, and its description beside the reason the refusal was
      // classed as.
      expect(eventsNamed("service_refresh_failed").map((e) => e.properties)).toEqual([
        expect.objectContaining({
          service: "atlassian",
          reason: "invalid_grant",
          kind: "permanent",
          consecutive_permanent: 1,
          reconnect_needed: false,
          http_status: 400,
          provider_error: "unauthorized_client",
          error_description: "refresh_token is invalid",
        }),
      ]);

      capture.mockClear();
      const unanswered = await connected("atlassian");
      answers = [UNAVAILABLE];
      await call(unanswered.userId, ATLASSIAN_TOOL);
      expect(await usageRows(unanswered.userId)).toEqual([]);
      expect(eventsNamed("tool_call")).toEqual([]);
      expect(eventsNamed("service_refresh_failed").map((e) => e.properties)).toEqual([
        expect.objectContaining({
          service: "atlassian",
          reason: "http_5xx",
          kind: "transient",
          consecutive_permanent: 0,
          reconnect_needed: false,
          http_status: 503,
          provider_error: null,
          error_description: null,
        }),
      ]);
    });
  });

  describe("everything else keeps main's answer", () => {
    const secondStrike = "needs reconnecting, the link, a prompt, and the mark";
    it.each(ATLASSIAN_GRANT_REFUSALS)(`Atlassian's second refusal, %s: ${secondStrike}`, async (_name, refusal) => {
      const { userId, connId } = await connected("atlassian");
      answers = [refusal, refusal];
      await call(userId, ATLASSIAN_TOOL);
      await expire(connId);
      const { result, prompts } = await call(userId, ATLASSIAN_TOOL);

      // First: the call was refused, never dispatched.
      expect(callPluginToolOnce).not.toHaveBeenCalled();
      const text = textOf(result);
      expect(text).toContain(
        `Your Atlassian account ${ACCOUNT} needs reconnecting: Atlassian no longer accepts the access it granted.`
      );
      expect(text).toMatch(new RegExp(`Connect it here: ${BASE}/connect/`));
      expect(result._meta).toEqual({ [NOT_CONNECTED_META_KEY]: { service: "atlassian", reason: "reconnect" } });
      // The prompt this client would get, which the first strike withholds.
      expect(prompts).toHaveLength(1);
    });

    it("Google's first invalid_grant: needs reconnecting, with the mark", async () => {
      const { userId } = await connected("google-workspace");
      answers = [GOOGLE_INVALID_GRANT];
      const { result } = await call(userId, GOOGLE_TOOL);

      // First: the call was refused, never dispatched.
      expect(callPluginToolOnce).not.toHaveBeenCalled();
      expect(textOf(result)).toContain(
        `Your Google Workspace account ${ACCOUNT} needs reconnecting: Google Workspace no longer accepts the access it granted.`
      );
      expect(result._meta).toEqual({
        [NOT_CONNECTED_META_KEY]: { service: "google-workspace", reason: "reconnect" },
      });
    });

    it("Google's first invalid_client: the transient words, nothing else", async () => {
      const { userId } = await connected("google-workspace");
      answers = [INVALID_CLIENT];
      expectMainTransientAnswer(await call(userId, GOOGLE_TOOL), "Google Workspace");
    });

    it("Atlassian's first invalid_client: the transient words, nothing else", async () => {
      const { userId } = await connected("atlassian");
      answers = [INVALID_CLIENT];
      expectMainTransientAnswer(await call(userId, ATLASSIAN_TOOL), "Atlassian");
    });

    it.each([
      ["with no description", UNAUTHORIZED_CLIENT],
      ["described as anything but the refresh token", UNAUTHORIZED_CLIENT_DESCRIBED],
      ["naming the refresh token as a grant type it may not use", UNAUTHORIZED_GRANT_TYPE],
    ])("Atlassian's first unauthorized_client %s: the transient words, nothing else", async (_name, refusal) => {
      const { userId, connId } = await connected("atlassian");
      answers = [refusal];
      expectMainTransientAnswer(await call(userId, ATLASSIAN_TOOL), "Atlassian");
      // Still a permanent refusal of our client: counted, under its own reason.
      const [row] = await db
        .select({ error: serviceConnections.lastRefreshError, count: serviceConnections.refreshPermanentFailures })
        .from(serviceConnections)
        .where(eq(serviceConnections.id, connId));
      expect(row).toEqual({ error: "unauthorized_client", count: 1 });
    });

    it("an unclassified answer (reason unexpected): the transient words, nothing else", async () => {
      const { userId, connId } = await connected("atlassian");
      answers = [UNCLASSIFIED];
      expectMainTransientAnswer(await call(userId, ATLASSIAN_TOOL), "Atlassian");
      const [row] = await db
        .select({ error: serviceConnections.lastRefreshError })
        .from(serviceConnections)
        .where(eq(serviceConnections.id, connId));
      expect(row.error).toBe("unexpected");
    });

    it("a 503: the transient words, nothing else", async () => {
      const { userId } = await connected("atlassian");
      answers = [UNAVAILABLE];
      expectMainTransientAnswer(await call(userId, ATLASSIAN_TOOL), "Atlassian");
    });

    it("unchanged behavior: a 403 invalid_grant from a provider that is not Atlassian is the transient words, and no strike", async () => {
      // Only Atlassian's own rule reads a 403 invalid_grant as a dead refresh
      // token. Every other provider keeps the generic rule, under which it
      // is not understood: not a refusal of the grant, and never counted.
      const { userId, connId } = await connected("notion");
      answers = [NOTION_INVALID_GRANT_AS_403, NOTION_INVALID_GRANT_AS_403];
      expectMainTransientAnswer(await call(userId, NOTION_TOOL), "Notion");
      expect(await strikes(connId)).toEqual({ error: "unexpected", count: 0 });
      expect(eventsNamed("service_refresh_failed").map((e) => e.properties)).toEqual([
        expect.objectContaining({
          service: "notion",
          reason: "unexpected",
          kind: "transient",
          consecutive_permanent: 0,
          reconnect_needed: false,
        }),
      ]);
      expect(eventsNamed("connect_link_issued")).toEqual([]);

      // The same answer again is answered the same way: nothing adds up
      // toward calling the connection dead.
      await expire(connId);
      expectMainTransientAnswer(await call(userId, NOTION_TOOL), "Notion");
      expect(await strikes(connId)).toEqual({ error: "unexpected", count: 0 });
      // Both answers were asked for, so both calls reached the refresh.
      expect(answers).toEqual([]);
    });
  });

  it("control: a refresh that succeeds reaches the plugin with the new token", async () => {
    // Proves the plugin assertions above can fail: the same call, with the
    // refusal taken away, is dispatched.
    const { userId } = await connected("atlassian");
    answers = [OK];
    const { result } = await call(userId, ATLASSIAN_TOOL);
    expect(textOf(result)).toBe("plugin answered");
    expect(callPluginToolOnce).toHaveBeenCalledTimes(1);
    expect(callPluginToolOnce.mock.calls[0][0]).toMatchObject({ userToken: "access-new" });
  });

  it("a scheduled run's first grant refusal pauses nothing", async () => {
    const { userId, connId } = await connected("atlassian");
    // The resolution a scheduled run's call would get is not a not-connected
    // outcome.
    answers = [ATLASSIAN_INVALID_GRANT];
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
    answers = [ATLASSIAN_INVALID_GRANT];
    const { result } = await call(userId, ATLASSIAN_TOOL, { surface: "agent" });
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
