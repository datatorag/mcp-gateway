/**
 * SCRUM-520 at the dispatch: every tool call records the names of its
 * top-level arguments, as the caller sent them, `account` included, on every
 * path that tracks the call: success, plugin error, thrown error, argument
 * refusal, not-connected refusal, built-ins and their catch, and the
 * carried-link refusal.
 *
 * Driven through a real client/server pair over InMemoryTransport, as the
 * other dispatch tests are; the database answers in order (server row, then
 * tool row) and the plugin call is a stand-in.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Database } from "@datatorag-mcp/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const trackToolCall = vi.fn().mockResolvedValue(undefined);
vi.mock("./track", () => ({
  trackToolCall: (...args: unknown[]) => trackToolCall(...args),
  trackConnectLinkEvent: vi.fn(async () => undefined),
}));
vi.mock("./mcp-analytics", () => ({
  trackMcpToolsListed: vi.fn().mockResolvedValue(undefined),
}));
const listConnectedAccounts = vi.fn();
vi.mock("./connected-accounts", () => ({
  listConnectedAccounts: (...a: unknown[]) => listConnectedAccounts(...a),
  accountsGrantingScope: vi.fn().mockResolvedValue([]),
}));
const callPluginToolOnce = vi.fn();
vi.mock("./user-tools", () => ({
  listUserToolRows: vi.fn().mockResolvedValue([]),
  buildPluginServerUrl: (row: { slug: string }) => `http://127.0.0.1:40000/${row.slug}/mcp`,
  callPluginToolOnce: (...args: unknown[]) => callPluginToolOnce(...args),
}));
vi.mock("./billing/enforce", () => ({
  checkCallAllowance: vi.fn().mockResolvedValue({ allowed: true }),
}));
vi.mock("./admin", () => ({ isAdmin: vi.fn().mockResolvedValue(false) }));
const resolveServiceToken = vi.fn();
vi.mock("./service-token", () => ({
  PLUGIN_SERVICE_MAP: { "gws-mcp": "google-workspace", "atlassian-mcp": "atlassian" },
  pluginContextHeaders: () => ({}),
  resolveServiceToken: (...args: unknown[]) => resolveServiceToken(...args),
}));
vi.mock("./user-email", () => ({
  resolveUserEmail: vi.fn().mockResolvedValue("member@example.com"),
}));
vi.mock("./connect-links", async (orig) => ({
  ...(await orig<typeof import("./connect-links")>()),
  issueConnectLink: vi.fn().mockResolvedValue({ id: "link-1", url: `https://gw.example.test/connect/${"L".repeat(43)}` }),
}));

import { createMcpServer } from "./mcp-server";
import type { ConnectionPool } from "./pool";
import { resetDownloadLinks, DOWNLOAD_PATH } from "./file-download";

const SERVER_ROW = { id: "srv-1", slug: "gws-mcp", containerPort: 40000, githubRepoUrl: null };
const SEARCH_SCHEMA = {
  type: "object",
  properties: { query: { type: "string" }, max_results: { type: "number" } },
  required: ["query"],
};

const selectLimit = vi.fn();
const where = () => ({ limit: selectLimit });
const dbMock = {
  select: () => ({ from: () => ({ where, leftJoin: () => ({ where }) }) }),
} as unknown as Database;
const poolMock = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;

async function connectedClient() {
  const server = createMcpServer("user-1", dbMock, poolMock, { baseUrl: "https://gw.example.test" });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  return client;
}

const textOf = (result: unknown) =>
  ((result as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text).join(" ");

/** The props of the one tool_call the last call tracked. */
function tracked(): { toolName: string; argumentNames: string | null | undefined; outcome: Record<string, unknown> } {
  expect(trackToolCall).toHaveBeenCalledTimes(1);
  return trackToolCall.mock.calls[0][1];
}

const STAMP = "smoke_value_stamp_520";
const SEARCH = "gws-mcp__gmail_search";

beforeEach(() => {
  vi.clearAllMocks();
  resetDownloadLinks();
  selectLimit.mockResolvedValue([SERVER_ROW]);
  resolveServiceToken.mockResolvedValue({ token: "token-fixture", accountEmail: "mail@example.com", scopes: null });
  callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "plugin answered" }] });
  listConnectedAccounts.mockResolvedValue([]);
});

describe("plugin calls record their argument names on every path", () => {
  it("success", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: SEARCH,
      arguments: { query: STAMP, max_results: 1, account: "mail@example.com" },
    });
    expect(result.isError).toBeFalsy();
    const t = tracked();
    expect(t.outcome.isError).toBe(false);
    expect(t.argumentNames).toBe("account,max_results,query");
    expect(JSON.stringify(t)).not.toContain(STAMP);
  });

  it("plugin error", async () => {
    callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "bad query" }], isError: true });
    const client = await connectedClient();
    await client.callTool({ name: SEARCH, arguments: { query: STAMP, account: "mail@example.com" } });
    const t = tracked();
    expect(t.outcome.isError).toBe(true);
    expect(t.argumentNames).toBe("account,query");
  });

  it("thrown error", async () => {
    callPluginToolOnce.mockRejectedValue(new Error("socket hang up"));
    const client = await connectedClient();
    await client.callTool({ name: SEARCH, arguments: { query: STAMP } });
    const t = tracked();
    expect(t.outcome.thrown).toBe(true);
    expect(t.argumentNames).toBe("query");
  });

  it("an unknown-argument refusal records the undeclared name, and account, from the raw arguments", async () => {
    selectLimit.mockReset();
    selectLimit.mockResolvedValueOnce([SERVER_ROW]).mockResolvedValueOnce([{ schema: SEARCH_SCHEMA }]);
    const client = await connectedClient();
    const result = await client.callTool({
      name: SEARCH,
      arguments: { query: STAMP, bogus_arg: STAMP, account: "mail@example.com" },
    });
    expect(textOf(result)).toContain('unknown argument "bogus_arg"');
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    const t = tracked();
    expect(t.argumentNames).toBe("account,bogus_arg,query");
    expect(t.argumentNames).not.toContain(STAMP);
  });

  it("a not-connected refusal, with account counted although resolution consumed it", async () => {
    resolveServiceToken.mockResolvedValue(null);
    const client = await connectedClient();
    const result = await client.callTool({
      name: SEARCH,
      arguments: { query: STAMP, account: "other@example.com" },
    });
    expect(result.isError).toBe(true);
    const t = tracked();
    expect(t.outcome.notConnected).toBe(true);
    expect(t.argumentNames).toBe("account,query");
  });
});

describe("built-ins record their argument names too", () => {
  it("a built-in with no arguments records null", async () => {
    const client = await connectedClient();
    await client.callTool({ name: "list_connected_accounts", arguments: {} });
    const t = tracked();
    expect(t.outcome.builtin).toBe(true);
    expect(t).toHaveProperty("argumentNames", null);
  });

  it("a built-in with arguments records them", async () => {
    const client = await connectedClient();
    await client.callTool({ name: "echo", arguments: { message: STAMP } });
    expect(tracked().argumentNames).toBe("message");
  });

  it("a built-in that throws records them in its catch", async () => {
    listConnectedAccounts.mockRejectedValue(new Error("db unreachable"));
    const client = await connectedClient();
    await client.callTool({ name: "list_connected_accounts", arguments: { verbose_flag: true } });
    const t = tracked();
    expect(t.outcome.thrown).toBe(true);
    expect(t.argumentNames).toBe("verbose_flag");
  });
});

describe("the carried-link refusal records them", () => {
  it("names the argument that carried the link, never the link", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array(Buffer.from("From: a@example.com\r\n\r\nbody\r\n")), {
          status: 200,
          headers: { "Content-Type": "message/rfc822", "X-File-Name": encodeURIComponent("fixture.eml") },
        })
      )
    );
    try {
      const client = await connectedClient();
      const minted = await client.callTool({
        name: "file_download_link",
        arguments: { file: { type: "gmail_message", message_id: "msg-fixture-1" } },
      });
      const url = String(JSON.parse(textOf(minted)).link.url);
      expect(url).toContain(DOWNLOAD_PATH);
      trackToolCall.mockClear();
      const result = await client.callTool({ name: "echo", arguments: { message: `see ${url}` } });
      expect(textOf(result)).toContain("cannot be passed to another tool");
      const t = tracked();
      expect(t.argumentNames).toBe("message");
      expect(JSON.stringify(t)).not.toContain(url);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/* The shape that makes a missed site hard: the dispatch tracks through one
 * closure that carries the names, so a new path cannot call trackToolCall
 * directly and forget them. */
describe("one tracking site", () => {
  it("mcp-server.ts calls trackToolCall in exactly one place", () => {
    const source = readFileSync(path.join(__dirname, "mcp-server.ts"), "utf8");
    expect(source.match(/\btrackToolCall\(/g) ?? []).toHaveLength(1);
  });
});
