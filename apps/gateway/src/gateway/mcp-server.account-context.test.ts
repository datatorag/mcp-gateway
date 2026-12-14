/**
 * GWS step 1, item 3: the Google plugin is told which account a call runs
 * as, so drive_search can name it. The address comes from the account row
 * the gateway resolved, never from the caller's `account` argument, and the
 * count of connected Google accounts decides whether the plugin says the
 * default was chosen over others.
 *
 * Same harness shape as the argument-validation dispatch test: a real MCP
 * client over an in-memory transport, the database and the plugin call
 * mocked; `pluginContextHeaders` is the real one.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

vi.mock("./track", () => ({ trackToolCall: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./mcp-analytics", () => ({ trackMcpAnalytics: vi.fn() }));
vi.mock("./connected-accounts", () => ({
  accountsGrantingScope: vi.fn().mockResolvedValue([]),
  listConnectedAccounts: vi.fn().mockResolvedValue([]),
}));
const callPluginToolOnce = vi.fn();
vi.mock("./user-tools", () => ({
  listUserToolRows: vi.fn().mockResolvedValue([]),
  buildPluginServerUrl: () => "http://127.0.0.1:40000/gws-mcp/mcp",
  callPluginToolOnce: (...args: unknown[]) => callPluginToolOnce(...args),
}));
vi.mock("./billing/enforce", () => ({ checkCallAllowance: vi.fn().mockResolvedValue({ allowed: true }) }));
vi.mock("./user-email", () => ({ resolveUserEmail: vi.fn().mockResolvedValue("member@example.com") }));
const resolveServiceToken = vi.fn();
const countServiceAccounts = vi.fn();
vi.mock("./service-token", async (orig) => ({
  ...(await orig<typeof import("./service-token")>()),
  resolveServiceToken: (...args: unknown[]) => resolveServiceToken(...args),
  countServiceAccounts: (...args: unknown[]) => countServiceAccounts(...args),
}));

import { createMcpServer } from "./mcp-server";
import type { ConnectionPool } from "./pool";

const selectLimit = vi.fn();
const dbMock = {
  select: () => ({ from: () => ({ where: () => ({ limit: selectLimit }) }) }),
} as unknown as Database;
const poolMock = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;

const SERVER_ROW = { id: "srv-1", slug: "gws-mcp", containerPort: 40000, githubRepoUrl: null };
const SEARCH_SCHEMA = { type: "object", properties: { query: { type: "string" } }, required: ["query"] };
// Every scope the gateway requests, so the scope pre-check lets the call by.
const FULL_SCOPES = "https://www.googleapis.com/auth/drive";

async function connectedClient() {
  const server = createMcpServer("user-1", dbMock, poolMock, { baseUrl: "https://gw.example.test" });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

type Sent = { args: Record<string, unknown>; contextHeaders: Record<string, string> };
const sent = () => callPluginToolOnce.mock.calls[0][0] as Sent;

beforeEach(() => {
  vi.clearAllMocks();
  selectLimit.mockResolvedValueOnce([SERVER_ROW]).mockResolvedValueOnce([{ schema: SEARCH_SCHEMA }]);
  callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "{}" }] });
});

describe("the Google plugin is told the account the call runs as", () => {
  it("with no account named and three connected, carries the default's address and two others", async () => {
    resolveServiceToken.mockResolvedValue({ token: "t", accountEmail: "work@example.com", scopes: FULL_SCOPES });
    countServiceAccounts.mockResolvedValue(3);
    const result = await (await connectedClient()).callTool({ name: "gws-mcp__drive_search", arguments: { query: "x" } });
    expect(result.isError).toBeFalsy();
    expect(sent().contextHeaders).toEqual({
      "X-DataToRAG-Account": "work%40example.com",
      "X-DataToRAG-Other-Accounts": "2",
    });
    expect(countServiceAccounts).toHaveBeenCalledWith(dbMock, "user-1", "google-workspace");
  });

  it("with no account named and one connected, carries the address alone", async () => {
    resolveServiceToken.mockResolvedValue({ token: "t", accountEmail: "work@example.com", scopes: FULL_SCOPES });
    countServiceAccounts.mockResolvedValue(1);
    await (await connectedClient()).callTool({ name: "gws-mcp__drive_search", arguments: { query: "x" } });
    expect(sent().contextHeaders).toEqual({ "X-DataToRAG-Account": "work%40example.com" });
  });

  it("with an account named, carries the RESOLVED address, never the argument, and counts nothing", async () => {
    // The caller's spelling differs from the row's: the header is the row's.
    resolveServiceToken.mockResolvedValue({ token: "t", accountEmail: "personal@example.com", scopes: FULL_SCOPES });
    await (await connectedClient()).callTool({
      name: "gws-mcp__drive_search",
      arguments: { query: "x", account: "Personal@Example.com" },
    });
    expect(resolveServiceToken).toHaveBeenCalledWith(dbMock, "user-1", "google-workspace", "Personal@Example.com");
    expect(sent().contextHeaders).toEqual({ "X-DataToRAG-Account": "personal%40example.com" });
    // The argument is consumed by resolution and never reaches the plugin.
    expect(sent().args).toEqual({ query: "x" });
    expect(countServiceAccounts).not.toHaveBeenCalled();
  });
});
