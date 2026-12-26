/**
 * POST /api/playground/call, the connections page's tool tester, pinned
 * against answers captured from the route before it went through the CallTool
 * dispatch.
 *
 * `old-route-shapes.json` holds what the old route (its own dispatch,
 * `executeUserTool`) answered for each case, status and body, captured at
 * commit 472828c1 against that code. A case either matches it exactly, or
 * says what changed and checks the old record still says what it did.
 *
 * The route now calls the tool through an in-process client of the gateway's
 * own MCP server, built unmetered, so the real CallTool dispatch runs here
 * with every check and no tracking. Mocked are the edges only: the session,
 * the database, the plugin call, token resolution, the allowance, and
 * `trackToolCall`, the dispatch's one door to the counter, the usage row, the
 * `tool_call` event, and the `first_tool_call` claim.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";

vi.mock("@/lib/session", () => ({ getSessionUserId: vi.fn(async () => "user-1") }));

/** `select().from().where().limit()` answers in ORDER, as the dispatch asks:
 * the server row first, then the tool row. */
const selectLimit = vi.fn();
vi.mock("@/lib/db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: selectLimit }) }) }) },
}));

const resolveUserEmail = vi.fn();
vi.mock("@/gateway/user-email", () => ({
  resolveUserEmail: (...args: unknown[]) => resolveUserEmail(...args),
}));

const callPluginToolOnce = vi.fn();
vi.mock("@/gateway/user-tools", () => ({
  listUserToolRows: vi.fn().mockResolvedValue([]),
  buildPluginServerUrl: () => "http://127.0.0.1:40000/mcp",
  callPluginToolOnce: (...args: unknown[]) => callPluginToolOnce(...args),
}));

const resolveServiceToken = vi.fn();
const pluginContextHeaders = vi.fn();
vi.mock("@/gateway/service-token", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/service-token")>()),
  resolveServiceToken: (...args: unknown[]) => resolveServiceToken(...args),
  pluginContextHeaders: (...args: unknown[]) => pluginContextHeaders(...args),
}));

const trackToolCall = vi.fn().mockResolvedValue(undefined);
vi.mock("@/gateway/track", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/track")>()),
  trackToolCall: (...args: unknown[]) => trackToolCall(...args),
}));
vi.mock("@/gateway/mcp-analytics", () => ({
  trackMcpToolsListed: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/gateway/connected-accounts", () => ({
  listConnectedAccounts: vi.fn().mockResolvedValue([]),
  accountsGrantingScope: vi.fn().mockResolvedValue([]),
}));
const checkCallAllowance = vi.fn();
vi.mock("@/gateway/billing/enforce", () => ({
  checkCallAllowance: (...args: unknown[]) => checkCallAllowance(...args),
}));
const revokeCarriedLinks = vi.fn();
vi.mock("@/gateway/file-download", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/file-download")>()),
  revokeCarriedLinks: (...args: unknown[]) => revokeCarriedLinks(...args),
}));

import { POST } from "./route";
import { TOOL_TESTER_CLIENT_NAME } from "@/gateway/playground/tool-tester";

type Shape = { status: number; body: unknown };
const OLD: Record<string, Shape> = JSON.parse(
  readFileSync(new URL("./old-route-shapes.json", import.meta.url), "utf8")
);

const SERVER_ROW = { id: "srv-1", slug: "gws-mcp", containerPort: 40000, githubRepoUrl: null };
const SEARCH_SCHEMA = {
  type: "object",
  properties: { query: { type: "string" }, max_results: { type: "number" } },
  required: ["query"],
};
const GWS_RUN_ARGS = { service: "drive", resource: "files", method: "list" };

async function call(body: unknown): Promise<Shape> {
  const res = await POST(
    new NextRequest("http://localhost/api/playground/call", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
  return { status: res.status, body: await res.json() };
}

/** The new route's answer for a result the dispatch flagged as an error. */
const errorResult = (text: string): Shape => ({
  status: 200,
  body: { result: { content: [{ type: "text", text }], isError: true } },
});

beforeEach(() => {
  vi.clearAllMocks();
  process.env.GWS_RUN_ALLOWED_ACCOUNTS = "listed@example.com";
  resolveUserEmail.mockResolvedValue("someone@example.com");
  selectLimit.mockReset();
  selectLimit.mockResolvedValueOnce([SERVER_ROW]).mockResolvedValueOnce([{ schema: SEARCH_SCHEMA }]);
  resolveServiceToken.mockResolvedValue({ token: "token-fixture", accountEmail: "me@example.com", scopes: null });
  checkCallAllowance.mockResolvedValue({ allowed: true });
  revokeCarriedLinks.mockReturnValue(new Set());
  pluginContextHeaders.mockResolvedValue({});
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
});

describe("POST /api/playground/call matches the old route", () => {
  it("success: the plugin's text blocks, joined, under result", async () => {
    callPluginToolOnce.mockResolvedValue({
      content: [
        { type: "text", text: "first block" },
        { type: "text", text: "second block" },
      ],
    });
    expect(await call({ tool: "gws-mcp__gmail_search", arguments: { query: "from:me" } })).toEqual(OLD.success);
  });

  it("success: a valid single-block call answers exactly the old shape", async () => {
    callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: '{"messages":[]}' }] });
    expect(await call({ tool: "gws-mcp__gmail_search", arguments: { query: "from:me", max_results: 5 } })).toEqual({
      status: 200,
      body: { result: { content: [{ type: "text", text: '{"messages":[]}' }], isError: false } },
    });
    // The same keys and types the old route answered a success with.
    expect(Object.keys(OLD.success.body as object)).toEqual(["result"]);
    expect(Object.keys((OLD.success.body as { result: object }).result)).toEqual(["content", "isError"]);
  });

  it("success: an `account` argument is still dropped, so the default account answers", async () => {
    callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    await call({ tool: "gws-mcp__gmail_search", arguments: { query: "x", account: "other@example.com" } });
    expect(resolveServiceToken).toHaveBeenCalledWith(expect.anything(), "user-1", "google-workspace", undefined);
    expect(callPluginToolOnce.mock.calls[0][0].args).toEqual({ query: "x" });
  });

  it("unknown tool: a name with no namespace is refused by the route, so no built-in is reachable here", async () => {
    expect(await call({ tool: "not_namespaced", arguments: {} })).toEqual(OLD["unknown tool, no namespace"]);
    expect(await call({ tool: "echo", arguments: { message: "hi" } })).toEqual({
      status: 400,
      body: { error: "Invalid tool name: echo" },
    });
    expect(trackToolCall).not.toHaveBeenCalled();
  });

  it("missing tool parameter", async () => {
    expect(await call({ arguments: {} })).toEqual(OLD["missing tool"]);
  });

  it("plugin error: an isError result from the plugin", async () => {
    callPluginToolOnce.mockResolvedValue({
      content: [{ type: "text", text: "Gmail API error 404: Requested entity was not found." }],
      isError: true,
      _meta: { "datatorag.com/error": { kind: "http", status: 404, reason: "notFound" } },
    });
    // The tool's own registry row, with no schema to check the arguments by.
    selectLimit.mockReset();
    selectLimit.mockResolvedValueOnce([SERVER_ROW]).mockResolvedValueOnce([{ schema: null, enabled: true }]);
    expect(await call({ tool: "gws-mcp__gmail_read", arguments: { message_id: "m-1" } })).toEqual(
      OLD["plugin error result"]
    );
  });
});

describe("POST /api/playground/call: what changed in shape, each against the old record", () => {
  it("gws_run refusal: the same words, now a 200 with isError under result (was a 403 under error); never metered", async () => {
    const got = await call({ tool: "gws-mcp__gws_run", arguments: GWS_RUN_ARGS });
    const old = OLD["gws_run refusal"] as { status: number; body: { error: string } };
    expect(old.status).toBe(403);
    expect(got).toEqual(errorResult(old.body.error));
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(checkCallAllowance).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
  });

  it("unknown server: the dispatch's words, a 200 with isError (was a 400 under error)", async () => {
    selectLimit.mockReset();
    selectLimit.mockResolvedValue([]);
    expect(OLD["unknown server"]).toEqual({ status: 400, body: { error: "Unknown server: nope-mcp" } });
    expect(await call({ tool: "nope-mcp__do_thing", arguments: {} })).toEqual(
      errorResult('Unknown server: "nope-mcp"')
    );
  });

  it("plugin throw: the old generic sentence, now a 200 with isError (was a 500 under error), and no transport detail", async () => {
    callPluginToolOnce.mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:40000"));
    const old = OLD["plugin throw"] as { status: number; body: { error: string } };
    expect(old.status).toBe(500);
    const got = await call({ tool: "gws-mcp__gmail_search", arguments: { query: "x" } });
    expect(got).toEqual(errorResult(old.body.error));
    const body = JSON.stringify(got.body);
    for (const detail of ["ECONNREFUSED", "127.0.0.1", "40000", "Error calling", "gws-mcp/"]) {
      expect(body).not.toContain(detail);
    }
    expect(trackToolCall).not.toHaveBeenCalled();
  });

  it("plugin identity: the plugin is told the tester's old client name, and gets the account's context headers", async () => {
    callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    pluginContextHeaders.mockResolvedValue({ "X-DataToRAG-Account": "me%40example.com" });
    await call({ tool: "gws-mcp__gmail_search", arguments: { query: "x" } });
    expect(callPluginToolOnce).toHaveBeenCalledWith(
      expect.objectContaining({
        clientName: "datatorag-playground",
        contextHeaders: { "X-DataToRAG-Account": "me%40example.com" },
      })
    );
  });

  it("a plugin with no service is refused in the old words, and never called", async () => {
    selectLimit.mockReset();
    selectLimit.mockResolvedValueOnce([{ id: "srv-9", slug: "legacy-mcp", containerPort: 40009, githubRepoUrl: null }]);
    expect(await call({ tool: "legacy-mcp__do_thing", arguments: {} })).toEqual(
      errorResult("No service mapping for legacy-mcp")
    );
    expect(callPluginToolOnce).not.toHaveBeenCalled();
  });

  it("not connected: the dispatch's sentence naming the service page, a 200 with isError (was a 403); never metered", async () => {
    resolveServiceToken.mockResolvedValue(null);
    expect(OLD["not connected"].status).toBe(403);
    expect(await call({ tool: "gws-mcp__gmail_search", arguments: { query: "x" } })).toEqual(
      errorResult(
        "google-workspace is not connected. Please connect it from the dashboard at /dashboard/connections/google-workspace before using gws-mcp tools."
      )
    );
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
  });

  for (const [shape, value] of [
    ["a string", "not an object"],
    ["an array", [1, 2]],
    ["a number", 7],
    ["null", null],
  ] as const) {
    it(`arguments that are ${shape} are refused with a 400 in words, before any dispatch`, async () => {
      expect(await call({ tool: "gws-mcp__gmail_search", arguments: value })).toEqual({
        status: 400,
        body: { error: "The arguments must be an object of named values." },
      });
      expect(selectLimit).not.toHaveBeenCalled();
      expect(checkCallAllowance).not.toHaveBeenCalled();
      expect(callPluginToolOnce).not.toHaveBeenCalled();
    });
  }
});

describe("POST /api/playground/call: the checks every other call gets, which the old route skipped, without metering", () => {
  it("runs every check, is never metered or tracked, and never sets first_tool_call", async () => {
    callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    const got = await call({ tool: "gws-mcp__gmail_search", arguments: { query: "x" } });
    expect(got.status).toBe(200);
    // The checks ran: the carried-link check, the allowance read, the token
    // and account resolution, and the plugin call with the resolved token.
    expect(revokeCarriedLinks).toHaveBeenCalledWith("user-1", expect.any(Function));
    expect(checkCallAllowance).toHaveBeenCalledWith(expect.anything(), "user-1");
    expect(resolveServiceToken).toHaveBeenCalledWith(expect.anything(), "user-1", "google-workspace", undefined);
    expect(callPluginToolOnce).toHaveBeenCalledWith(expect.objectContaining({ userToken: "token-fixture" }));
    // Nothing reached the tracking door, behind which sit the counter, the
    // usage row, the tool_call event, and the first_tool_call claim.
    expect(trackToolCall).not.toHaveBeenCalled();
  });

  it("an over-cap user is refused with the same words, and nothing is written", async () => {
    const words =
      "Monthly free-plan limit reached (250 tool calls). Your allowance resets at the start of your next period, or upgrade to Pro from the dashboard for a higher allowance.";
    checkCallAllowance.mockResolvedValue({ allowed: false, message: words });
    expect(await call({ tool: "gws-mcp__gmail_search", arguments: { query: "x" } })).toEqual(errorResult(words));
    expect(checkCallAllowance).toHaveBeenCalledWith(expect.anything(), "user-1");
    expect(resolveServiceToken).not.toHaveBeenCalled();
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
  });

  it("introduces itself as the tool tester", () => {
    expect(TOOL_TESTER_CLIENT_NAME).toBe("datatorag-tool-tester");
  });

  it("a tool with no registry row is an unknown tool, in the dispatch's words, and the plugin is never called", async () => {
    selectLimit.mockReset();
    selectLimit.mockResolvedValueOnce([SERVER_ROW]).mockResolvedValueOnce([]);
    expect(await call({ tool: "gws-mcp__gmail_made_up", arguments: {} })).toEqual(
      errorResult('Unknown tool: "gws-mcp__gmail_made_up"')
    );
    expect(resolveServiceToken).not.toHaveBeenCalled();
    expect(callPluginToolOnce).not.toHaveBeenCalled();
  });

  it("argument validation: a missing required argument is refused before any plugin is reached", async () => {
    const got = await call({ tool: "gws-mcp__gmail_search", arguments: { max_results: 5 } });
    const text = (got.body as { result: { content: [{ text: string }] } }).result.content[0].text;
    expect(got.status).toBe(200);
    expect(text).toContain("missing required argument");
    expect(text).toContain("query");
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(resolveServiceToken).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
  });

  it("argument validation: an argument the tool does not take is refused", async () => {
    const got = await call({ tool: "gws-mcp__gmail_search", arguments: { query: "x", label: "INBOX" } });
    expect(JSON.stringify(got.body)).toContain('unknown argument \\"label\\"');
    expect(callPluginToolOnce).not.toHaveBeenCalled();
  });

  it("the scope pre-check: a Google grant without Gmail is refused before dispatch", async () => {
    resolveServiceToken.mockResolvedValue({
      token: "token-fixture",
      accountEmail: "me@example.com",
      scopes: "openid email https://www.googleapis.com/auth/drive",
    });
    const got = await call({ tool: "gws-mcp__gmail_search", arguments: { query: "x" } });
    expect(JSON.stringify(got.body)).toContain('"isError":true');
    expect(JSON.stringify(got.body)).toContain("Gmail");
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
  });

  it("the carried-link check: arguments holding a live link are refused before anything runs", async () => {
    revokeCarriedLinks.mockReturnValue(new Set(["download"]));
    const got = await call({ tool: "gws-mcp__gmail_search", arguments: { query: "x" } });
    expect(revokeCarriedLinks).toHaveBeenCalledWith("user-1", expect.any(Function));
    expect(JSON.stringify(got.body)).toContain("carries a download link");
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(selectLimit).not.toHaveBeenCalled();
  });
});
