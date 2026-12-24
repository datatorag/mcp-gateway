/**
 * The unmetered server: one built by `createToolTesterServer` runs every
 * CallTool check and tracks nothing; `createMcpServer`, which the HTTP
 * `/mcp` server, the agent and the test runner use, cannot build one; and
 * only the tool tester's in-process construction asks for one.
 *
 * `trackToolCall` is the dispatch's one door to metering: the period counter,
 * the usage row, the `tool_call` event, and the `first_tool_call` claim all
 * sit behind it. So "nothing written" is asserted at that door, and "MCP and
 * agent calls still meter and track as before" is asserted as the same call
 * reaching it, once, with the same fields.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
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
vi.mock("./connected-accounts", () => ({
  accountsGrantingScope: vi.fn().mockResolvedValue([]),
  listConnectedAccounts: vi.fn().mockResolvedValue([]),
}));
const callPluginToolOnce = vi.fn();
vi.mock("./user-tools", () => ({
  listUserToolRows: vi.fn().mockResolvedValue([]),
  buildPluginServerUrl: () => "http://127.0.0.1:40000/mcp",
  callPluginToolOnce: (...args: unknown[]) => callPluginToolOnce(...args),
}));
const checkCallAllowance = vi.fn();
vi.mock("./billing/enforce", () => ({
  checkCallAllowance: (...args: unknown[]) => checkCallAllowance(...args),
}));
const resolveServiceToken = vi.fn();
vi.mock("./service-token", () => ({
  PLUGIN_SERVICE_MAP: { "gws-mcp": "google-workspace" },
  pluginContextHeaders: async () => ({}),
  resolveServiceToken: (...args: unknown[]) => resolveServiceToken(...args),
}));

import { createMcpServer, createToolTesterServer } from "./mcp-server";
import type { ConnectionPool } from "./pool";

const selectLimit = vi.fn();
const dbMock = {
  select: () => ({ from: () => ({ where: () => ({ limit: selectLimit }) }) }),
} as unknown as Database;
const poolMock = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;

const SERVER_ROW = { id: "srv-1", slug: "gws-mcp", containerPort: 40000, githubRepoUrl: null };
const SCHEMA = { type: "object", properties: { query: { type: "string" } }, required: ["query"] };

type Construction = {
  label: string;
  opts: { surface?: "mcp" | "agent"; clientId?: string; baseUrl?: string };
  clientName: string;
  tester?: true;
};
const MCP: Construction = { label: "an MCP client", opts: { baseUrl: "https://gw.example.test", clientId: "client-1" }, clientName: "some-client" };
const AGENT: Construction = { label: "the agent", opts: { surface: "agent", clientId: "web" }, clientName: "datatorag-agent" };
const TESTER: Construction = { label: "the tool tester", opts: { surface: "mcp", clientId: "web" }, clientName: "datatorag-tool-tester", tester: true };

async function callAs(c: Construction, args: Record<string, unknown>) {
  const server = c.tester
    ? createToolTesterServer("user-1", dbMock, { surface: "mcp", clientId: "web", unmetered: true })
    : createMcpServer("user-1", dbMock, poolMock, c.opts);
  const client = new Client({ name: c.clientName, version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client.callTool({ name: "gws-mcp__gmail_search", arguments: args });
}

beforeEach(() => {
  vi.clearAllMocks();
  selectLimit.mockReset();
  selectLimit.mockResolvedValueOnce([SERVER_ROW]).mockResolvedValueOnce([{ schema: SCHEMA }]);
  checkCallAllowance.mockResolvedValue({ allowed: true });
  resolveServiceToken.mockResolvedValue({ token: "token-fixture", accountEmail: "me@example.com", scopes: null });
  callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "plugin answered" }] });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("MCP and agent calls still meter and track exactly as before", () => {
  for (const c of [MCP, AGENT]) {
    it(`${c.label}: one tracked call, with its client and surface`, async () => {
      const result = await callAs(c, { query: "x" });
      expect(result.isError).toBeFalsy();
      expect(trackToolCall).toHaveBeenCalledTimes(1);
      expect(trackToolCall.mock.calls[0][1]).toMatchObject({
        userId: "user-1",
        toolName: "gws-mcp__gmail_search",
        connectorType: "google-workspace",
        accountEmail: "me@example.com",
        clientId: c.opts?.clientId,
        clientName: c.clientName,
        outcome: { thrown: false, isError: false, source: c.opts?.surface ?? "mcp" },
      });
    });

    it(`${c.label}: an argument refusal is tracked as before`, async () => {
      await callAs(c, {});
      expect(trackToolCall).toHaveBeenCalledTimes(1);
      expect(trackToolCall.mock.calls[0][1]).toMatchObject({ outcome: { isError: true } });
    });
  }
});

describe("a server built unmetered", () => {
  it("runs the call and its checks, and tracks nothing", async () => {
    const result = await callAs(TESTER, { query: "x" });
    expect(result.isError).toBeFalsy();
    expect(checkCallAllowance).toHaveBeenCalledWith(dbMock, "user-1");
    expect(resolveServiceToken).toHaveBeenCalledTimes(1);
    expect(callPluginToolOnce).toHaveBeenCalledTimes(1);
    expect(trackToolCall).not.toHaveBeenCalled();
  });

  it("still refuses a call the tool cannot take, and tracks nothing", async () => {
    const result = await callAs(TESTER, {});
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("missing required argument");
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
  });

  it("still refuses an over-cap user, in the same words as an MCP or agent call", async () => {
    checkCallAllowance.mockResolvedValue({ allowed: false, message: "Monthly free-plan limit reached (250 tool calls)." });
    const answers = [];
    for (const c of [MCP, AGENT, TESTER]) {
      selectLimit.mockReset();
      answers.push(await callAs(c, { query: "x" }));
    }
    expect(answers[2]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[1]);
    expect(answers[2].isError).toBe(true);
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
  });
});

describe("only the tool tester's construction sets unmetered", () => {
  const GATEWAY = path.resolve(__dirname, "../..");
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) return name === "node_modules" ? [] : sources(full);
      return /\.(ts|tsx|mts)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) ? [full] : [];
    });

  /** The code of a file with its comments taken out, so prose that says
   * "unmetered:" is not read as a setting. */
  const code = (file: string) =>
    readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("no other source file sets it", () => {
    const setters = [...sources(path.join(GATEWAY, "src")), path.join(GATEWAY, "server.ts")]
      // A property set in an object literal; a type's `unmetered: true;`
      // declares, and is not a setting.
      .filter((file) => /\bunmetered\s*:(?![^\n]*;)/.test(code(file)))
      .map((file) => path.relative(GATEWAY, file));
    expect(setters).toEqual(["src/gateway/playground/tool-tester.ts"]);
  });
});

describe("createMcpServer cannot build an unmetered server", () => {
  it("does not take the option by type", () => {
    // Compiled, never run: the line is a type error without the directive.
    const build = () =>
      // @ts-expect-error createMcpServer's options cannot carry unmetered
      createMcpServer("user-1", dbMock, poolMock, { surface: "mcp", unmetered: true });
    expect(build).toBeTypeOf("function");
  });

  it("refuses it at runtime, so options spread from request input cannot carry it", () => {
    const fromInput = JSON.parse('{"surface":"mcp","unmetered":true}') as Record<string, never>;
    expect(() => createMcpServer("user-1", dbMock, poolMock, { ...fromInput })).toThrow(
      "createMcpServer takes no unmetered option"
    );
    expect(() => createMcpServer("user-1", dbMock, poolMock, { unmetered: undefined })).toThrow();
  });

  it("is what the HTTP server, the agent and the test runner call, and only the tool tester calls createToolTesterServer", () => {
    const GATEWAY = path.resolve(__dirname, "../..");
    const read = (rel: string) => readFileSync(path.join(GATEWAY, rel), "utf8");
    // The HTTP server builds its sessions in the endpoint module it mounts.
    expect(read("server.ts")).toContain("mountMcpEndpoint(");
    expect(read("server.ts")).not.toContain("createToolTesterServer");
    for (const rel of ["src/gateway/mcp-endpoint.ts", "src/mastra/mcp/client.ts", "src/gateway/tests/execute.ts"]) {
      expect(read(rel)).toContain("createMcpServer(");
      expect(read(rel)).not.toContain("createToolTesterServer");
    }
    const sources = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) return sources(full);
        return /\.(ts|tsx|mts)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) ? [full] : [];
      });
    const callers = sources(path.join(GATEWAY, "src"))
      .filter((file) => /createToolTesterServer\(/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(GATEWAY, file))
      .sort();
    expect(callers).toEqual(["src/gateway/mcp-server.ts", "src/gateway/playground/tool-tester.ts"]);
  });
});
