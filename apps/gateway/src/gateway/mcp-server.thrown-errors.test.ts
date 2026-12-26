/**
 * A thrown internal error never reaches an MCP client with its detail: a
 * database host and port, a loopback address, a driver's words. The client
 * gets an `isError` result with the generic sentence; the server log keeps
 * the detail. Deliberate errors (a plugin's own failed result, a built-in's
 * refusal, words written for the caller) are untouched.
 *
 * Same harness as the argument-validation dispatch test: a real MCP client
 * over an in-memory transport, the database and the plugin call mocked. The
 * database's `select().from().where().limit()` answers in order: the server
 * row, then the tool row.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const trackToolCall = vi.fn().mockResolvedValue(undefined);
vi.mock("./track", () => ({
  trackToolCall: (...args: unknown[]) => trackToolCall(...args),
}));
vi.mock("./mcp-analytics", () => ({
  trackMcpToolsListed: vi.fn().mockResolvedValue(undefined),
}));
const listConnectedAccounts = vi.fn();
vi.mock("./connected-accounts", () => ({
  accountsGrantingScope: vi.fn().mockResolvedValue([]),
  listConnectedAccounts: (...args: unknown[]) => listConnectedAccounts(...args),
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
  PLUGIN_SERVICE_MAP: { "atlassian-mcp": "atlassian" },
  pluginContextHeaders: () => ({}),
  resolveServiceToken: (...args: unknown[]) => resolveServiceToken(...args),
}));

import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer, INTERNAL_ERROR_MARKER, UNRESOLVED_TOOL_NAME } from "./mcp-server";
import { PoolTimeoutError } from "./pool";
import { checkCallAllowance } from "./billing/enforce";
import type { ConnectionPool } from "./pool";
import { GENERIC_ERROR_MESSAGE, UserFacingError } from "../lib/errors";

const selectLimit = vi.fn();
const dbMock = {
  select: () => ({ from: () => ({ where: () => ({ limit: selectLimit }) }) }),
} as unknown as Database;
const poolMock = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;

const SERVER_ROW = { id: "srv-2", slug: "atlassian-mcp", containerPort: 40001, githubRepoUrl: null };
const TOOL = "atlassian-mcp__jira_get_issue";
/** The tool's registry row, as the dispatch reads it: a plugin tool is
 * called only while the registry holds one. */
const TOOL_ROW = { schema: null, enabled: true };
const DB_DETAIL = "write CONNECT_TIMEOUT db.internal:5432";
const PLUGIN_DETAIL = "connect ECONNREFUSED 127.0.0.1:40000";
const LEAKS = ["5432", "127.0.0.1", ":40000", "db.internal", "/"];

async function connectedClient() {
  const server = createMcpServer("user-1", dbMock, poolMock, { baseUrl: "https://gw.example.test" });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

/** The call's answer, or the JSON-RPC error it was refused with, so a
 * thrown handler shows up as a failed assertion rather than a crash. */
async function call(name: string, args: Record<string, unknown>): Promise<unknown> {
  const client = await connectedClient();
  return client.callTool({ name, arguments: args }).catch((e: Error) => ({ rpcError: e.message }));
}

const text = (result: unknown): string =>
  ((result as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join(" ");

const MARKER = "datatorag.com/error";
/** The failure marker a result carries, or undefined. */
const markerOf = (result: unknown) => (result as { _meta?: Record<string, unknown> })._meta?.[MARKER];

function expectGeneric(result: unknown) {
  expect(result).toMatchObject({ isError: true });
  expect(text(result)).toBe(GENERIC_ERROR_MESSAGE);
  // Everything on the wire but the marker's own key, which is ours and fixed.
  const { _meta, ...rest } = result as { _meta?: Record<string, unknown> };
  const wire = JSON.stringify({ ...rest, _meta: _meta ? Object.values(_meta) : undefined });
  for (const leak of LEAKS) expect(wire).not.toContain(leak);
}

let errorLog: ReturnType<typeof vi.spyOn>;
const logged = () => errorLog.mock.calls.map((args: unknown[]) => args.map(String).join(" ")).join("\n");

beforeEach(() => {
  vi.clearAllMocks();
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  selectLimit.mockResolvedValueOnce([SERVER_ROW]).mockResolvedValueOnce([TOOL_ROW]);
  resolveServiceToken.mockResolvedValue({ token: "token-fixture", accountEmail: "jira@example.com", scopes: null });
  callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "plugin answered" }] });
  listConnectedAccounts.mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a database failure before dispatch", () => {
  beforeEach(() => {
    selectLimit.mockReset();
    selectLimit.mockRejectedValue(new Error(DB_DETAIL));
  });

  it("answers an isError result with the generic sentence, never the driver text", async () => {
    const result = await call(TOOL, { issue_key: "FIX-1" });
    expectGeneric(result);
    // A database failure is no transport failure: no kind for a retry.
    expect(markerOf(result)).toBeUndefined();
    expect(callPluginToolOnce).not.toHaveBeenCalled();
  });

  it("keeps the detail and the tool name in the server log", async () => {
    await call(TOOL, { issue_key: "FIX-1" });
    expect(logged()).toContain(DB_DETAIL);
    expect(logged()).toContain(TOOL);
  });

  it("is tracked as our own failure with a fixed note, under a fixed name while the tool is unresolved", async () => {
    await call(TOOL, { issue_key: "FIX-1" });
    expect(trackToolCall).toHaveBeenCalledTimes(1);
    const event = trackToolCall.mock.calls[0][1] as { toolName: string; errorMessage: string; outcome: { thrown: boolean; errorMessage?: string } };
    expect(event.toolName).toBe(UNRESOLVED_TOOL_NAME);
    expect(event.outcome.thrown).toBe(true);
    expect(event.errorMessage).toBe(INTERNAL_ERROR_MARKER);
    expect(event.outcome.errorMessage).toBe(INTERNAL_ERROR_MARKER);
  });
});

describe("the tool name the caller sent", () => {
  const FORGED = "x\n[route-error] forged line";

  it("is logged JSON-encoded, so it cannot start a log line of its own", async () => {
    // The allowance read comes before the name is parsed.
    vi.mocked(checkCallAllowance).mockRejectedValueOnce(new Error(DB_DETAIL));
    await call(FORGED, {});
    expect(logged()).toContain(JSON.stringify(FORGED));
    expect(logged()).not.toContain(FORGED);
    expect(trackToolCall.mock.calls[0][1]).toMatchObject({ toolName: UNRESOLVED_TOOL_NAME });
  });

  it("is tracked once the server is found, as the plugin path tracks it", async () => {
    resolveServiceToken.mockRejectedValue(new Error(DB_DETAIL));
    const result = await call(TOOL, { issue_key: "FIX-1" });
    expectGeneric(result);
    expect(trackToolCall.mock.calls[0][1]).toMatchObject({ toolName: TOOL, outcome: { thrown: true } });
  });
});

describe("a database failure inside a built-in", () => {
  beforeEach(() => {
    listConnectedAccounts.mockRejectedValue(new Error(DB_DETAIL));
  });

  it("answers the generic sentence and keeps the detail in the log", async () => {
    const result = await call("list_connected_accounts", {});
    expectGeneric(result);
    expect(markerOf(result)).toBeUndefined();
    expect(logged()).toContain(DB_DETAIL);
    expect(logged()).toContain("list_connected_accounts");
  });

  it("stores the fixed note, not the driver text", async () => {
    await call("list_connected_accounts", {});
    expect(trackToolCall).toHaveBeenCalledTimes(1);
    const event = trackToolCall.mock.calls[0][1] as { errorMessage: string; outcome: { thrown: boolean; errorMessage?: string } };
    expect(event.outcome.thrown).toBe(true);
    expect(event.errorMessage).toBe(INTERNAL_ERROR_MARKER);
    expect(event.outcome.errorMessage).toBe(INTERNAL_ERROR_MARKER);
  });
});

/** What fetch rejects with when the port is closed: a TypeError whose cause
 * is the system error naming the address. */
const refused = () =>
  new TypeError("fetch failed", { cause: Object.assign(new Error(PLUGIN_DETAIL), { code: "ECONNREFUSED" }) });

describe("a plugin call that rejects with a transport error", () => {
  beforeEach(() => {
    callPluginToolOnce.mockRejectedValue(refused());
  });

  it("answers the generic sentence, marked unreachable, and keeps the detail in the log", async () => {
    const result = await call(TOOL, { issue_key: "FIX-1" });
    expectGeneric(result);
    expect(markerOf(result)).toEqual({ kind: "unreachable" });
    expect(logged()).toContain(PLUGIN_DETAIL);
  });

  it("marks a pool timeout transient: nothing was sent, and its message names a server id", async () => {
    callPluginToolOnce.mockRejectedValue(new PoolTimeoutError("Connection pool timeout after 5000ms for server srv-2"));
    const result = await call(TOOL, { issue_key: "FIX-1" });
    expectGeneric(result);
    expect(markerOf(result)).toEqual({ kind: "transient" });
  });

  it("keeps a request timeout's words and no kind: the call may still be running", async () => {
    callPluginToolOnce.mockRejectedValue(new McpError(ErrorCode.RequestTimeout, "Request timed out"));
    const result = await call(TOOL, { issue_key: "FIX-1" });
    expect(result).toMatchObject({ isError: true });
    expect(text(result)).toBe("Error calling atlassian-mcp/jira_get_issue: MCP error -32001: Request timed out");
    expect(markerOf(result)).toBeUndefined();
  });

  it("gives a database error thrown from the plugin call no transport kind", async () => {
    callPluginToolOnce.mockRejectedValue(new Error(DB_DETAIL));
    const result = await call(TOOL, { issue_key: "FIX-1" });
    expectGeneric(result);
    expect(markerOf(result)).toBeUndefined();
  });

  it("stores the fixed note, tracked as thrown", async () => {
    await call(TOOL, { issue_key: "FIX-1" });
    expect(trackToolCall).toHaveBeenCalledTimes(1);
    const event = trackToolCall.mock.calls[0][1] as { errorMessage: string; outcome: { thrown: boolean } };
    expect(event.outcome.thrown).toBe(true);
    expect(event.errorMessage).toBe(INTERNAL_ERROR_MARKER);
  });
});

describe("a tool with no registry row", () => {
  it("is answered as an unknown tool before anything can throw: no token, no plugin, nothing tracked", async () => {
    selectLimit.mockReset();
    selectLimit.mockResolvedValueOnce([SERVER_ROW]).mockResolvedValueOnce([]);
    resolveServiceToken.mockRejectedValue(new Error(DB_DETAIL));
    callPluginToolOnce.mockRejectedValue(refused());
    const result = await call(TOOL, { issue_key: "FIX-1" });
    expect(result).toEqual({ content: [{ type: "text", text: `Unknown tool: "${TOOL}"` }], isError: true });
    expect(resolveServiceToken).not.toHaveBeenCalled();
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
  });
});

describe("deliberate errors are unchanged", () => {
  it("a plugin's own isError result reaches the client as the plugin wrote it", async () => {
    const own = {
      content: [{ type: "text", text: "Error: Jira GET /issue/FIX-1 failed (404): not found" }],
      isError: true,
    };
    callPluginToolOnce.mockResolvedValue(own);
    const result = await call(TOOL, { issue_key: "FIX-1" });
    expect(result).toMatchObject({ isError: true });
    expect(text(result)).toBe(own.content[0].text);
  });

  it("a built-in's own refusal reaches the client as written", async () => {
    const result = await call("echo", {});
    expect(result).toMatchObject({ isError: true });
    expect(text(result)).toBe("echo: message is required and must be a string");
  });

  it("a thrown error whose words were written for the caller keeps them", async () => {
    const words = "the connection to jira_add_attachment failed while the file was being handed over.";
    callPluginToolOnce.mockRejectedValue(new UserFacingError(words));
    const result = await call(TOOL, { issue_key: "FIX-1" });
    expect(result).toMatchObject({ isError: true });
    expect(text(result)).toBe(`Error calling atlassian-mcp/jira_get_issue: ${words}`);
    const event = trackToolCall.mock.calls[0][1] as { errorMessage: string; outcome: { thrown: boolean } };
    expect(event.outcome.thrown).toBe(true);
    expect(event.errorMessage).toBe(words);
  });
});
