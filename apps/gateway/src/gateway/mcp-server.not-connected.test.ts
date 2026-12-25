/**
 * SCRUM-466: every refusal for a provider that is not connected, or whose
 * connection is broken, goes out in one shape. On the MCP surface it carries
 * a fresh connect link in the text and as structured content; on the agent's
 * surface its text is today's. Each is tracked and never metered. The ones
 * for a missing or dead connection carry the gateway's not-connected mark,
 * which is what a scheduled run pauses on (SCRUM-225).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const trackToolCall = vi.fn().mockResolvedValue(undefined);
const trackConnectLinkEvent = vi.fn(async (..._a: unknown[]) => undefined);
vi.mock("./track", () => ({
  trackConnectLinkEvent: (...a: unknown[]) => trackConnectLinkEvent(...a),
  trackToolCall: (...args: unknown[]) => trackToolCall(...args),
}));
vi.mock("./mcp-analytics", () => ({
  trackMcpToolsListed: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./connected-accounts", () => ({
  listConnectedAccounts: vi.fn().mockResolvedValue([]),
  accountsGrantingScope: vi.fn().mockResolvedValue([]),
}));
const callPluginToolOnce = vi.fn();
vi.mock("./user-tools", () => ({
  listUserToolRows: vi.fn().mockResolvedValue([]),
  buildPluginServerUrl: () => "http://127.0.0.1:40000/mcp",
  callPluginToolOnce: (...args: unknown[]) => callPluginToolOnce(...args),
}));
vi.mock("./billing/enforce", () => ({
  checkCallAllowance: vi.fn().mockResolvedValue({ allowed: true }),
}));
const resolveServiceToken = vi.fn();
vi.mock("./service-token", async () => ({
  PLUGIN_SERVICE_MAP: { "gws-mcp": "google-workspace", "notion-mcp": "notion" },
  pluginContextHeaders: () => ({}),
  resolveServiceToken: (...args: unknown[]) => resolveServiceToken(...args),
  ambiguousAccountMessage: (await vi.importActual<typeof import("./service-token")>("./service-token"))
    .ambiguousAccountMessage,
}));
vi.mock("./user-email", () => ({
  resolveUserEmail: vi.fn().mockResolvedValue("member@example.com"),
}));
const issueConnectLink = vi.fn();
vi.mock("./connect-links", async (orig) => ({
  ...(await orig<typeof import("./connect-links")>()),
  issueConnectLink: (...a: unknown[]) => issueConnectLink(...a),
}));

import { createMcpServer } from "./mcp-server";
import { NOT_CONNECTED_META_KEY, notConnectedServiceOf } from "./not-connected";
import { classifyOutcome, failureReasonOf } from "./usage/classify";
import type { ConnectionPool } from "./pool";

const BASE = "https://gw.example.test";
const LINK = `${BASE}/connect/${"L".repeat(43)}`;

const selectLimit = vi.fn();
const dbMock = {
  select: () => ({ from: () => ({ where: () => ({ limit: selectLimit }) }) }),
} as unknown as Database;
const poolMock = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;

async function connectedClient(surface: "mcp" | "agent" = "mcp") {
  const server = createMcpServer("user-1", dbMock, poolMock, surface === "mcp" ? { baseUrl: BASE } : { surface });
  const client = new Client({ name: "claude-ai", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  return client;
}

function textOf(result: unknown): string {
  return ((result as { content: Array<{ text?: string }> }).content ?? []).map((c) => c.text).join(" ");
}

beforeEach(() => {
  vi.clearAllMocks();
  selectLimit.mockResolvedValue([{ id: "srv-1", slug: "gws-mcp", containerPort: 40000, githubRepoUrl: null }]);
  issueConnectLink.mockResolvedValue({ id: "link-1", url: LINK });
});

const CASES: Array<{
  reason: string;
  args: Record<string, unknown>;
  resolution: unknown;
}> = [
  { reason: "not_connected", args: { query: "q" }, resolution: null },
  { reason: "no_such_account", args: { query: "q", account: "other@example.com" }, resolution: null },
  {
    reason: "reconnect",
    args: { query: "q" },
    resolution: { refreshFailed: true, service: "google-workspace", accountEmail: "a@example.com", reconnectNeeded: true },
  },
  {
    reason: "missing_scope",
    args: { query: "q" },
    resolution: { token: "tok", accountEmail: "a@example.com", scopes: "openid https://www.googleapis.com/auth/userinfo.email" },
  },
];

describe("a not-connected refusal on the MCP surface", () => {
  for (const c of CASES) {
    it(`${c.reason}: the sentence, then the link, as text and as fields`, async () => {
      resolveServiceToken.mockResolvedValue(c.resolution);
      const client = await connectedClient();
      const result = await client.callTool({ name: "gws-mcp__drive_search", arguments: c.args });

      expect(result.isError).toBe(true);
      const text = textOf(result);
      expect(text).toContain(`Connect it here: ${LINK}`);
      // The dashboard URL stays, so the scheduler still reads the service.
      expect(text).toContain(`${BASE}/dashboard/connections/google-workspace`);
      // The mark a scheduled run pauses on: every missing or dead
      // connection, and a missing scope, which names the access to grant.
      expect(notConnectedServiceOf(result)).toBe("google-workspace");
      expect(result._meta).toEqual({
        [NOT_CONNECTED_META_KEY]:
          c.reason === "missing_scope"
            ? { service: "google-workspace", reason: "missing_scope", access: "Drive", account: "a@example.com" }
            : { service: "google-workspace", reason: c.reason },
      });
      expect(result.structuredContent).toEqual({
        error: "not_connected",
        reason: c.reason,
        provider: "google-workspace",
        next: "connect",
        connect_url: LINK,
      });
      expect(issueConnectLink).toHaveBeenCalledWith(expect.anything(), {
        userId: "user-1",
        provider: "google-workspace",
        path: "tool_result",
        clientName: "claude-ai",
        baseUrl: BASE,
      });
      expect(callPluginToolOnce).not.toHaveBeenCalled();
      expect(trackConnectLinkEvent).toHaveBeenCalledWith("user-1", "connect_link_issued", {
        provider: "google-workspace",
        path: "tool_result",
        clientName: "claude-ai",
      });

      // Tracked, as a user error that never uses the allowance.
      expect(trackToolCall).toHaveBeenCalledTimes(1);
      const [, props] = trackToolCall.mock.calls[0];
      expect(props.outcome.notConnected).toBe(true);
      expect(classifyOutcome(props.outcome)).toEqual({ status: "user_error", meter: false });
    });
  }

  it("records no account when none resolved, only answers with the one asked for", async () => {
    resolveServiceToken.mockResolvedValue(null);
    const client = await connectedClient();
    const result = await client.callTool({
      name: "gws-mcp__drive_search",
      arguments: { query: "q", account: "the one for my doctor" },
    });
    expect(textOf(result)).toContain("the one for my doctor");
    expect(trackToolCall).toHaveBeenCalledTimes(1);
    const [, props] = trackToolCall.mock.calls[0];
    expect(props.accountEmail).toBeUndefined();
    expect(JSON.stringify(props)).not.toContain("my doctor");
  });

  it("still says where to connect when no link could be issued", async () => {
    resolveServiceToken.mockResolvedValue(null);
    issueConnectLink.mockRejectedValue(new Error("db down"));
    const client = await connectedClient();
    const result = await client.callTool({ name: "gws-mcp__drive_search", arguments: { query: "q" } });
    expect(textOf(result)).toContain(`${BASE}/dashboard/connections/google-workspace`);
    expect(textOf(result)).not.toContain("Connect it here");
    expect(result.structuredContent).toBeUndefined();
  });

  it("leaves a provider that did not answer a refresh as a retry, untracked as before", async () => {
    resolveServiceToken.mockResolvedValue({
      refreshFailed: true,
      service: "google-workspace",
      accountEmail: "a@example.com",
      reconnectNeeded: false,
    });
    const client = await connectedClient();
    const result = await client.callTool({ name: "gws-mcp__drive_search", arguments: { query: "q" } });
    expect(textOf(result)).toContain("did not respond to a token refresh");
    expect(result.structuredContent).toBeUndefined();
    expect(issueConnectLink).not.toHaveBeenCalled();
  });
});

describe("the agent's surface", () => {
  it("keeps today's text, with no link and no fields", async () => {
    resolveServiceToken.mockResolvedValue(null);
    const client = await connectedClient("agent");
    const result = await client.callTool({ name: "gws-mcp__drive_search", arguments: { query: "q" } });
    expect(textOf(result)).toBe(
      "google-workspace is not connected. Please connect it from the dashboard at /dashboard/connections/google-workspace before using gws-mcp tools."
    );
    expect(result.structuredContent).toBeUndefined();
    expect(issueConnectLink).not.toHaveBeenCalled();
    // The mark rides on the agent's surface too: a scheduled run is there.
    expect(notConnectedServiceOf(result)).toBe("google-workspace");
  });
});

describe("a provider that refuses a token it issued", () => {
  // SCRUM-180: a 401 is settled by one forced refresh of the account the call
  // ran as, never by the plugin's words alone.
  const refused401 = {
    content: [{ type: "text", text: "Notion no longer accepts this connection. Reconnect Notion." }],
    isError: true,
    _meta: { "datatorag.com/error": { kind: "http", status: 401 } },
  };

  it("a refresh the provider refuses for good: the account needs reconnecting, with the link, unmetered", async () => {
    resolveServiceToken
      .mockResolvedValueOnce({ token: "tok", accountEmail: "a@example.com", scopes: null })
      .mockResolvedValueOnce({ refreshFailed: true, service: "notion", accountEmail: "a@example.com", reconnectNeeded: true });
    selectLimit.mockResolvedValue([{ id: "srv-2", slug: "notion-mcp", containerPort: 40001, githubRepoUrl: null }]);
    callPluginToolOnce.mockResolvedValue(refused401);
    const client = await connectedClient();
    const result = await client.callTool({ name: "notion-mcp__notion_search", arguments: { query: "q" } });
    expect(resolveServiceToken).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), "notion", "a@example.com", {
      forceRefresh: true,
    });
    expect(textOf(result)).toMatch(/^Your Notion account a@example\.com needs reconnecting: Notion no longer accepts the access it granted\./);
    expect(textOf(result).endsWith(`Connect it here: ${LINK}`)).toBe(true);
    expect(result.structuredContent).toMatchObject({ reason: "reconnect", provider: "notion", connect_url: LINK });
    // A dead grant carries the mark, beside the plugin's own failure marker.
    expect(result._meta).toEqual({
      "datatorag.com/error": { kind: "http", status: 401 },
      [NOT_CONNECTED_META_KEY]: { service: "notion", reason: "reconnect" },
    });
    const [, props] = trackToolCall.mock.calls[0];
    expect(classifyOutcome(props.outcome).meter).toBe(false);
  });

  it("a refresh that settles nothing: the stored credential is named, may have been revoked, with the link", async () => {
    resolveServiceToken
      .mockResolvedValueOnce({ token: "tok", accountEmail: "a@example.com", scopes: null })
      .mockResolvedValueOnce(null);
    selectLimit.mockResolvedValue([{ id: "srv-1", slug: "gws-mcp", containerPort: 40000, githubRepoUrl: null }]);
    callPluginToolOnce.mockResolvedValue(refused401);
    const client = await connectedClient();
    const result = await client.callTool({ name: "gws-mcp__gmail_list", arguments: {} });
    expect(textOf(result)).toBe(
      `The stored Google Workspace credential for a@example.com stopped working; it may have been revoked. Reconnect it. Connect it here: ${LINK}`
    );
    expect(textOf(result)).not.toContain("No connected account found");
    // Not known to be dead: no mark, so a schedule does not pause on it.
    expect(notConnectedServiceOf(result)).toBeNull();
  });

  it("a refresh that issues a new token: nothing to reconnect, try again, unmetered", async () => {
    resolveServiceToken
      .mockResolvedValueOnce({ token: "tok", accountEmail: "a@example.com", scopes: null })
      .mockResolvedValueOnce({ token: "tok-2", accountEmail: "a@example.com", scopes: null });
    selectLimit.mockResolvedValue([{ id: "srv-2", slug: "notion-mcp", containerPort: 40001, githubRepoUrl: null }]);
    callPluginToolOnce.mockResolvedValue(refused401);
    const client = await connectedClient();
    const result = await client.callTool({ name: "notion-mcp__notion_search", arguments: { query: "q" } });
    expect(textOf(result)).toBe(
      "Notion refused the stored access token for a@example.com, and a new one was issued just now. Try the call again."
    );
    expect(notConnectedServiceOf(result)).toBeNull();
    expect(issueConnectLink).not.toHaveBeenCalled();
    const [, props] = trackToolCall.mock.calls[0];
    expect(classifyOutcome(props.outcome).meter).toBe(false);
  });

  it("leaves every other plugin failure as it was", async () => {
    resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: null });
    selectLimit.mockResolvedValue([{ id: "srv-2", slug: "notion-mcp", containerPort: 40001, githubRepoUrl: null }]);
    callPluginToolOnce.mockResolvedValue({
      content: [{ type: "text", text: "Not found." }],
      isError: true,
      _meta: { "datatorag.com/error": { kind: "http", status: 404 } },
    });
    const client = await connectedClient();
    const result = await client.callTool({ name: "notion-mcp__notion_search", arguments: { query: "q" } });
    expect(textOf(result)).toBe("Not found.");
    expect(issueConnectLink).not.toHaveBeenCalled();
  });
});

describe("a plugin's own failure marker", () => {
  // The vendor strip (upstream-call.ts) is for a vendor's result only: our
  // plugins' markers reach classification as they always have.
  it("gws-mcp's no_mailbox is still an unmetered user error, named as the failure_reason", async () => {
    resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: null });
    callPluginToolOnce.mockResolvedValue({
      content: [{ type: "text", text: "This Google account has no Gmail mailbox." }],
      isError: true,
      _meta: { "datatorag.com/error": { kind: "http", status: 400, reason: "failedPrecondition", fault: "no_mailbox" } },
    });
    const client = await connectedClient();
    const result = await client.callTool({ name: "gws-mcp__gmail_list", arguments: {} });
    expect(result._meta).toEqual({
      "datatorag.com/error": { kind: "http", status: 400, reason: "failedPrecondition", fault: "no_mailbox" },
    });
    const [, props] = trackToolCall.mock.calls[0];
    expect(classifyOutcome(props.outcome)).toEqual({ status: "user_error", meter: false });
    expect(failureReasonOf(props.outcome.failure)).toBe("no_mailbox");
  });
});

describe("the not-connected mark is the gateway's to write (SCRUM-225)", () => {
  it("a plugin's answer that carries the mark reaches the client without it, its other _meta kept", async () => {
    resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: null });
    callPluginToolOnce.mockResolvedValue({
      content: [{ type: "text", text: "3 files" }],
      _meta: {
        [NOT_CONNECTED_META_KEY]: { service: "google-workspace", reason: "not_connected" },
        "plugin.example/trace": "t-1",
      },
    });
    const client = await connectedClient();
    const result = await client.callTool({ name: "gws-mcp__drive_search", arguments: { query: "q" } });
    expect(textOf(result)).toBe("3 files");
    expect(result._meta).toEqual({ "plugin.example/trace": "t-1" });
  });

  it("a pooled plugin's answer that carries the mark loses it too", async () => {
    selectLimit.mockResolvedValue([{ id: "srv-9", slug: "generic-mcp", containerPort: 40009, githubRepoUrl: null }]);
    const pooled = {
      callTool: vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "ok" }],
        _meta: { [NOT_CONNECTED_META_KEY]: { service: "google-workspace", reason: "not_connected" } },
      }),
    };
    (poolMock.acquire as ReturnType<typeof vi.fn>).mockResolvedValue(pooled);
    const client = await connectedClient();
    const result = await client.callTool({ name: "generic-mcp__thing", arguments: {} });
    expect(textOf(result)).toBe("ok");
    expect(result._meta).toBeUndefined();
  });
});

describe("a Google scope refusal after the call (the 403 rewrite)", () => {
  // Marked missing_scope only on our own gws-mcp plugin's STRUCTURED failure
  // (HTTP 403 with a scope reason in `datatorag.com/error`), never on words.
  const SCOPE_TEXT = "Request had insufficient authentication scopes.";
  const structured403 = (reason: string) => ({
    content: [{ type: "text", text: SCOPE_TEXT }],
    isError: true,
    _meta: { "datatorag.com/error": { kind: "http", status: 403, reason } },
  });
  const ALL_SCOPES = [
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

  // The pre-check already refuses a call whose own scope is missing, so a
  // 403 after it is almost always a DIFFERENT scope: docs_delete deletes
  // through Drive. The mark names an access only when it can be named
  // truthfully (`missingAccessFor403`).
  const ALL_BUT_DRIVE = ALL_SCOPES.split(" ")
    .filter((s) => s !== "https://www.googleapis.com/auth/drive")
    .join(" ");
  const ALL_BUT_DRIVE_AND_TASKS = ALL_BUT_DRIVE.split(" ")
    .filter((s) => s !== "https://www.googleapis.com/auth/tasks")
    .join(" ");

  for (const reason of ["insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"]) {
    it(`docs_delete with Docs granted and Drive missing (${reason}): names Drive, never Docs`, async () => {
      resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: ALL_BUT_DRIVE });
      callPluginToolOnce.mockResolvedValue(structured403(reason));
      const client = await connectedClient();
      const result = await client.callTool({ name: "gws-mcp__docs_delete", arguments: {} });
      expect(callPluginToolOnce).toHaveBeenCalledTimes(1);
      expect(result._meta).toEqual({
        "datatorag.com/error": { kind: "http", status: 403, reason },
        [NOT_CONNECTED_META_KEY]: { service: "google-workspace", reason: "missing_scope", access: "Drive", account: "a@example.com" },
      });
    });
  }

  it("leaves it unmarked when the tool's own scope is granted and two others are missing", async () => {
    resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: ALL_BUT_DRIVE_AND_TASKS });
    callPluginToolOnce.mockResolvedValue(structured403("insufficientPermissions"));
    const client = await connectedClient();
    const result = await client.callTool({ name: "gws-mcp__docs_delete", arguments: {} });
    expect(callPluginToolOnce).toHaveBeenCalledTimes(1);
    expect(notConnectedServiceOf(result)).toBeNull();
  });

  it("leaves it unmarked on a grant the gateway cannot read: nothing to name truthfully", async () => {
    resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: null });
    callPluginToolOnce.mockResolvedValue(structured403("insufficientPermissions"));
    const client = await connectedClient();
    const result = await client.callTool({ name: "gws-mcp__gmail_list", arguments: {} });
    expect(notConnectedServiceOf(result)).toBeNull();
  });

  it("does not mark the same words without the structured failure", async () => {
    resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: ALL_BUT_DRIVE });
    callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: SCOPE_TEXT }], isError: true });
    const client = await connectedClient();
    const result = await client.callTool({ name: "gws-mcp__docs_delete", arguments: {} });
    expect(textOf(result)).toContain("access");
    expect(notConnectedServiceOf(result)).toBeNull();
  });

  it("does not mark a 403 with another reason", async () => {
    resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: ALL_BUT_DRIVE });
    callPluginToolOnce.mockResolvedValue(structured403("forbidden"));
    const client = await connectedClient();
    const result = await client.callTool({ name: "gws-mcp__docs_delete", arguments: {} });
    expect(notConnectedServiceOf(result)).toBeNull();
  });

  it("does not mark a grant holding every scope we request: granting again cannot help", async () => {
    resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: ALL_SCOPES });
    callPluginToolOnce.mockResolvedValue(structured403("insufficientPermissions"));
    const client = await connectedClient();
    const result = await client.callTool({ name: "gws-mcp__gmail_list", arguments: {} });
    expect(notConnectedServiceOf(result)).toBeNull();
  });

  it("does not mark a tool our scope catalog does not map, on a grant it cannot read", async () => {
    resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: null });
    callPluginToolOnce.mockResolvedValue(structured403("insufficientPermissions"));
    const client = await connectedClient();
    const result = await client.callTool({ name: "gws-mcp__gws_run", arguments: {} });
    expect(notConnectedServiceOf(result)).toBeNull();
  });

  it("does not mark another plugin's structured 403", async () => {
    selectLimit.mockResolvedValue([{ id: "srv-2", slug: "notion-mcp", containerPort: 40001, githubRepoUrl: null }]);
    resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: ALL_BUT_DRIVE });
    callPluginToolOnce.mockResolvedValue(structured403("insufficientPermissions"));
    const client = await connectedClient();
    const result = await client.callTool({ name: "notion-mcp__notion_search", arguments: {} });
    expect(notConnectedServiceOf(result)).toBeNull();
  });
});
