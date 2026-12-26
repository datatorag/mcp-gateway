/**
 * SCRUM-392: a call with a missing required argument, or an argument the
 * tool does not take, is refused by the gateway before any plugin is
 * reached, against the registry's own schema.
 *
 * Same harness shape as the file-crossing dispatch test: a real MCP client
 * over an in-memory transport, the database and the plugin call mocked.
 * The database's `select().from().where().limit()` answers in ORDER: the
 * server row first, then the tool row, which is how the dispatch asks.
 *
 * The same harness holds the rule the validation rests on: a plugin tool is
 * called only while the registry holds its row.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const trackToolCall = vi.fn().mockResolvedValue(undefined);
vi.mock("./track", () => ({
  trackToolCall: (...args: unknown[]) => trackToolCall(...args),
}));
vi.mock("./mcp-analytics", () => ({
  trackMcpAnalytics: vi.fn(),
}));
vi.mock("./connected-accounts", () => ({
  accountsGrantingScope: vi.fn().mockResolvedValue([]),
  listConnectedAccounts: vi.fn().mockResolvedValue([]),
}));
const callPluginToolOnce = vi.fn();
vi.mock("./user-tools", () => ({
  listUserToolRows: vi.fn().mockResolvedValue([]),
  buildPluginServerUrl: () => "http://127.0.0.1:40000/atlassian-mcp/mcp",
  callPluginToolOnce: (...args: unknown[]) => callPluginToolOnce(...args),
}));
vi.mock("./billing/enforce", () => ({
  checkCallAllowance: vi.fn().mockResolvedValue({ allowed: true }),
}));
const resolveServiceToken = vi.fn();
vi.mock("./service-token", () => ({
  PLUGIN_SERVICE_MAP: { "atlassian-mcp": "atlassian", "gws-mcp": "google-workspace" },
  pluginContextHeaders: () => ({}),
  resolveServiceToken: (...args: unknown[]) => resolveServiceToken(...args),
}));

import { createMcpServer } from "./mcp-server";
import type { ConnectionPool } from "./pool";

const selectLimit = vi.fn();
const dbMock = {
  select: () => ({ from: () => ({ where: () => ({ limit: selectLimit }) }) }),
} as unknown as Database;
const poolMock = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;

const SERVER_ROW = { id: "srv-2", slug: "atlassian-mcp", containerPort: 40001, githubRepoUrl: null };
const COMMENT_SCHEMA = {
  type: "object",
  properties: {
    issue_key: { type: "string" },
    comment: { type: "string" },
  },
  required: ["issue_key", "comment"],
};

async function connectedClient() {
  const server = createMcpServer("user-1", dbMock, poolMock, { baseUrl: "https://gw.example.test" });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const text = (result: unknown): string =>
  ((result as { content: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join(" ");

beforeEach(() => {
  vi.clearAllMocks();
  selectLimit.mockResolvedValueOnce([SERVER_ROW]).mockResolvedValueOnce([{ schema: COMMENT_SCHEMA }]);
  resolveServiceToken.mockResolvedValue({ token: "token-fixture", accountEmail: "jira@example.com", scopes: null });
  callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "plugin answered" }] });
});

describe("a call the tool cannot take is refused before any plugin is reached", () => {
  it("names a missing required argument, and the plugin is never called", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "atlassian-mcp__jira_add_comment",
      arguments: { issue_key: "FIX-1" },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("missing required argument");
    expect(text(result)).toContain("comment");
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(resolveServiceToken).not.toHaveBeenCalled();
  });

  it("names an unknown argument, and the plugin is never called", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "atlassian-mcp__jira_add_comment",
      arguments: { issue_key: "FIX-1", body: "hello" },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('unknown argument "body"');
    expect(text(result)).toContain("missing required argument");
    expect(callPluginToolOnce).not.toHaveBeenCalled();
  });

  it("is tracked as a user error, never thrown", async () => {
    const client = await connectedClient();
    await client.callTool({ name: "atlassian-mcp__jira_add_comment", arguments: {} });
    expect(trackToolCall).toHaveBeenCalledTimes(1);
    const event = trackToolCall.mock.calls[0][1] as {
      toolName: string;
      outcome: { thrown: boolean; isError: boolean; errorMessage?: string };
    };
    expect(event.toolName).toBe("atlassian-mcp__jira_add_comment");
    expect(event.outcome.thrown).toBe(false);
    expect(event.outcome.isError).toBe(true);
    expect(event.outcome.errorMessage).toContain("missing required argument");
  });
});

/** MCP makes `arguments` optional, and some clients leave out an empty one. */
describe("a call sent with no arguments at all", () => {
  it("runs a tool that needs none", async () => {
    selectLimit.mockReset();
    selectLimit
      .mockResolvedValueOnce([SERVER_ROW])
      .mockResolvedValueOnce([{ schema: { type: "object", properties: {} }, enabled: true }]);
    const client = await connectedClient();
    const result = await client.callTool({ name: "atlassian-mcp__jira_list_fields" });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toBe("plugin answered");
    expect((callPluginToolOnce.mock.calls[0][0] as { args: unknown }).args).toEqual({});
  });

  it("is still told what a tool requires", async () => {
    const client = await connectedClient();
    const result = await client.callTool({ name: "atlassian-mcp__jira_add_comment" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("missing required argument");
    expect(callPluginToolOnce).not.toHaveBeenCalled();
  });
});

it("a refused call records no account, since the argument is only the caller's text", async () => {
  const client = await connectedClient();
  await client.callTool({
    name: "atlassian-mcp__jira_add_comment",
    arguments: { account: "please look in my private mailbox" },
  });
  expect(trackToolCall).toHaveBeenCalledTimes(1);
  const event = trackToolCall.mock.calls[0][1] as { accountEmail?: string };
  expect(event.accountEmail).toBeUndefined();
  expect(JSON.stringify(event)).not.toContain("private mailbox");
});

describe("calls the tool can take are untouched", () => {
  it("passes a valid call through to the plugin, with the injected account allowed", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "atlassian-mcp__jira_add_comment",
      arguments: { issue_key: "FIX-1", comment: "hello", account: "jira@example.com" },
    });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toBe("plugin answered");
    expect(callPluginToolOnce).toHaveBeenCalledTimes(1);
    const sent = callPluginToolOnce.mock.calls[0][0] as { args: Record<string, unknown> };
    // The account was consumed by token resolution, as on any call.
    expect(sent.args).toEqual({ issue_key: "FIX-1", comment: "hello" });
  });

});

/* A plugin tool is callable only while the registry holds its row. A name
 * under a real server with no row is answered as a name that does not exist,
 * before the arguments are read, a token is resolved, or the plugin is
 * reached. */
describe("a plugin tool with no registry row", () => {
  const MADE_UP = "atlassian-mcp__jira_made_up_tool";
  const UNKNOWN_TOOL = { content: [{ type: "text", text: `Unknown tool: "${MADE_UP}"` }], isError: true };
  const noRow = () => {
    selectLimit.mockReset();
    selectLimit.mockResolvedValueOnce([SERVER_ROW]).mockResolvedValueOnce([]);
  };

  it("is answered as an unknown tool, in the gateway's own words", async () => {
    noRow();
    const client = await connectedClient();
    expect(await client.callTool({ name: MADE_UP, arguments: { anything: "goes" } })).toEqual(UNKNOWN_TOOL);
  });

  it("reaches nothing: no token resolved, no plugin called, nothing tracked or metered", async () => {
    noRow();
    const client = await connectedClient();
    await client.callTool({ name: MADE_UP, arguments: { anything: "goes" } });
    expect(resolveServiceToken).not.toHaveBeenCalled();
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(poolMock.acquire).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
  });

  it("is answered the same for an account that has not connected the provider: no connect link", async () => {
    noRow();
    resolveServiceToken.mockResolvedValue(null);
    const client = await connectedClient();
    const result = await client.callTool({ name: MADE_UP, arguments: {} });
    expect(result).toEqual(UNKNOWN_TOOL);
    expect(text(result)).not.toMatch(/connect/i);
    expect(result.structuredContent).toBeUndefined();
    expect(resolveServiceToken).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
  });

  it("control: the same account, calling a tool that has its row, is told the provider is not connected", async () => {
    resolveServiceToken.mockResolvedValue(null);
    const client = await connectedClient();
    const result = await client.callTool({
      name: "atlassian-mcp__jira_add_comment",
      arguments: { issue_key: "FIX-1", comment: "hello" },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("atlassian is not connected");
    expect(resolveServiceToken).toHaveBeenCalledTimes(1);
    expect(callPluginToolOnce).not.toHaveBeenCalled();
  });

  it("is not read for its arguments: a call the tool's schema would refuse gets the unknown-tool answer", async () => {
    noRow();
    const client = await connectedClient();
    const result = await client.callTool({ name: "atlassian-mcp__jira_add_comment", arguments: {} });
    expect(text(result)).toBe('Unknown tool: "atlassian-mcp__jira_add_comment"');
    expect(text(result)).not.toContain("missing required argument");
    expect(trackToolCall).not.toHaveBeenCalled();
  });
});

/* SCRUM-458: an alias declared with x-alias-of reaches the plugin, which maps
 * it; before this the gateway refused it as the canonical argument missing. */
describe("an alias declared in the registry schema", () => {
  const ALIAS_SCHEMA = {
    type: "object",
    properties: {
      issue_key: { type: "string" },
      comment: { type: "string" },
      body: { type: "string", "x-alias-of": "comment" },
    },
    required: ["issue_key", "comment"],
  };

  it("is passed through to the plugin as the caller sent it", async () => {
    selectLimit.mockReset();
    selectLimit.mockResolvedValueOnce([SERVER_ROW]).mockResolvedValueOnce([{ schema: ALIAS_SCHEMA }]);
    const client = await connectedClient();
    const result = await client.callTool({
      name: "atlassian-mcp__jira_add_comment",
      arguments: { issue_key: "FIX-1", body: "hello" },
    });
    expect(result.isError).toBeFalsy();
    expect(callPluginToolOnce).toHaveBeenCalledTimes(1);
    const sent = callPluginToolOnce.mock.calls[0][0] as { args: Record<string, unknown> };
    expect(sent.args).toEqual({ issue_key: "FIX-1", body: "hello" });
  });

  it("given with its canonical, is refused before the plugin, in the plugin's words", async () => {
    selectLimit.mockReset();
    selectLimit.mockResolvedValueOnce([SERVER_ROW]).mockResolvedValueOnce([{ schema: ALIAS_SCHEMA }]);
    const client = await connectedClient();
    const result = await client.callTool({
      name: "atlassian-mcp__jira_add_comment",
      arguments: { issue_key: "FIX-1", comment: "a", body: "b" },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('jira_add_comment: give "comment" or "body", not both. Nothing was sent.');
    expect(callPluginToolOnce).not.toHaveBeenCalled();
  });
});
