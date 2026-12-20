/**
 * A restricted connector's plugin tools at dispatch: a holder who is not
 * entitled to the connector (Slack, Brevo, and PostHog are for staff) gets
 * the unknown-tool answer, the same bytes a name nobody registered gets,
 * before the allowance gate, so the call is never metered, never tracked as
 * a tool_call, and never reaches the plugin. Staff are unchanged, and so is
 * a user who holds no such connection. The listing side is in
 * user-tools.restricted-connector.test.ts.
 *
 * Driven through a real client/server pair over InMemoryTransport, like
 * mcp-server.gws-run.test.ts, whose harness this mirrors.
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
const checkCallAllowance = vi.fn();
vi.mock("./billing/enforce", () => ({
  checkCallAllowance: (...args: unknown[]) => checkCallAllowance(...args),
}));
vi.mock("./service-token", () => ({
  PLUGIN_SERVICE_MAP: { "gws-mcp": "google-workspace", "slack-mcp": "slack" },
  pluginContextHeaders: () => ({}),
  resolveServiceToken: vi.fn().mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: null }),
}));
const isAdmin = vi.fn();
vi.mock("./admin", () => ({ isAdmin: (...args: unknown[]) => isAdmin(...args) }));
const listHeldServiceIds = vi.fn();
vi.mock("./connected-services", () => ({
  listHeldServiceIds: (...args: unknown[]) => listHeldServiceIds(...args),
}));

const callUpstreamTool = vi.fn();
vi.mock("./upstream-call", async (orig) => ({
  ...(await orig<typeof import("./upstream-call")>()),
  callUpstreamTool: (...args: unknown[]) => callUpstreamTool(...args),
}));
const listUpstreamTools = vi.fn();
vi.mock("./upstream-tools", async (orig) => ({
  ...(await orig<typeof import("./upstream-tools")>()),
  listUpstreamTools: (...args: unknown[]) => listUpstreamTools(...args),
}));

import { createMcpServer } from "./mcp-server";
import { resolveServiceToken } from "./service-token";
import type { ConnectionPool } from "./pool";

const selectLimit = vi.fn();
const dbMock = {
  select: () => ({ from: () => ({ where: () => ({ limit: selectLimit }) }) }),
} as unknown as Database;
const poolMock = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;

async function connectedClient(surface?: "mcp" | "agent") {
  const server = createMcpServer("user-1", dbMock, poolMock, { surface });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const SLACK = { name: "slack-mcp__slack_channels_list", arguments: { limit: 5 } };

beforeEach(() => {
  vi.clearAllMocks();
  isAdmin.mockResolvedValue(false);
  listHeldServiceIds.mockResolvedValue(new Set(["slack"]));
  selectLimit.mockResolvedValue([{ id: "srv-1", slug: "slack-mcp", containerPort: 40000, githubRepoUrl: null }]);
  checkCallAllowance.mockResolvedValue({ allowed: true });
  callPluginToolOnce.mockResolvedValue({ isError: false, content: [{ type: "text", text: "{}" }] });
});

describe("a restricted connector's tool at dispatch", () => {
  it("answers a holder who is not staff exactly as an unknown tool, byte for byte", async () => {
    const client = await connectedClient();
    const refused = await client.callTool(SLACK);
    // The answer a name nobody registered gets, from the same server.
    const unknown = await client.callTool({ name: "no_such_tool", arguments: {} });
    expect(JSON.stringify(unknown)).toBe(
      JSON.stringify({ content: [{ type: "text", text: 'Unknown tool: "no_such_tool"' }], isError: true })
    );
    expect(JSON.stringify(refused)).toBe(JSON.stringify(unknown).replace('\\"no_such_tool\\"', `\\"${SLACK.name}\\"`));
  });

  it("is never metered, never tracked, and never reaches the plugin", async () => {
    await (await connectedClient()).callTool(SLACK);
    expect(checkCallAllowance).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
    expect(callPluginToolOnce).not.toHaveBeenCalled();
  });

  it("answers the agent's in-process server the same way", async () => {
    const client = await connectedClient("agent");
    expect(JSON.stringify(await client.callTool(SLACK))).toBe(
      JSON.stringify({ content: [{ type: "text", text: `Unknown tool: "${SLACK.name}"` }], isError: true })
    );
    expect(callPluginToolOnce).not.toHaveBeenCalled();
  });

  it("answers a vendor-served tool the same way, with no token resolved and no call to the vendor", async () => {
    listHeldServiceIds.mockResolvedValue(new Set(["posthog"]));
    selectLimit.mockResolvedValue([{ id: "srv-3", slug: "posthog-mcp", containerPort: 40002, githubRepoUrl: null }]);
    const result = await (await connectedClient()).callTool({ name: "posthog__exec", arguments: { command: "x", context: "y" } });
    expect(JSON.stringify(result)).toBe(
      JSON.stringify({ content: [{ type: "text", text: 'Unknown tool: "posthog__exec"' }], isError: true })
    );
    expect(checkCallAllowance).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
    expect(resolveServiceToken).not.toHaveBeenCalled();
    expect(listUpstreamTools).not.toHaveBeenCalled();
    expect(callUpstreamTool).not.toHaveBeenCalled();
  });

  it("lets a staff holder call it", async () => {
    isAdmin.mockResolvedValue(true);
    const result = await (await connectedClient()).callTool(SLACK);
    expect(result.isError).toBeFalsy();
    expect(callPluginToolOnce).toHaveBeenCalledTimes(1);
  });

  it("leaves a user who holds no such connection on today's path, past the gate", async () => {
    listHeldServiceIds.mockResolvedValue(new Set());
    await (await connectedClient()).callTool(SLACK);
    expect(checkCallAllowance).toHaveBeenCalledTimes(1);
    expect(isAdmin).not.toHaveBeenCalled();
  });

  it("reads nothing more for a public connector's tool", async () => {
    selectLimit.mockResolvedValue([{ id: "srv-2", slug: "gws-mcp", containerPort: 40001, githubRepoUrl: null }]);
    const result = await (await connectedClient()).callTool({ name: "gws-mcp__gmail_search", arguments: { query: "x" } });
    expect(result.isError).toBeFalsy();
    expect(listHeldServiceIds).not.toHaveBeenCalled();
    expect(isAdmin).not.toHaveBeenCalled();
  });
});
