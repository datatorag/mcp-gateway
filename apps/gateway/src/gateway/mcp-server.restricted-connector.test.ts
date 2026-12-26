/**
 * A restricted connector's tools at dispatch (Slack, Brevo, and PostHog are
 * for staff): for every user who is not entitled, holder or not, a call by
 * name answers exactly as a name with no registered server does, at the same
 * point in the order (past the allowance gate, at the server lookup),
 * untracked, with no token resolved, no connect link, and no plugin or
 * vendor reached. Staff call them. The listing side is in
 * user-tools.restricted-connector.test.ts.
 *
 * Driven through a real client/server pair over InMemoryTransport, like
 * mcp-server.gws-run.test.ts, whose harness this mirrors.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { tools, type Database } from "@datatorag-mcp/db";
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
const resolveServiceToken = vi.fn();
vi.mock("./service-token", () => ({
  PLUGIN_SERVICE_MAP: { "gws-mcp": "google-workspace", "slack-mcp": "slack", "brevo-mcp": "brevo", "posthog-mcp": "posthog" },
  pluginContextHeaders: () => ({}),
  resolveServiceToken: (...args: unknown[]) => resolveServiceToken(...args),
}));
const issueConnectLink = vi.fn();
vi.mock("./connect-links", async (orig) => ({
  ...(await orig<typeof import("./connect-links")>()),
  issueConnectLink: (...args: unknown[]) => issueConnectLink(...args),
}));
const isAdmin = vi.fn();
vi.mock("./admin", () => ({ isAdmin: (...args: unknown[]) => isAdmin(...args) }));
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
import type { ConnectionPool } from "./pool";
import { GENERIC_ERROR_MESSAGE } from "../lib/errors";

/** The registry's servers, by slug: what the server lookup finds. */
const SERVERS: Record<string, { id: string; slug: string; containerPort: number; githubRepoUrl: null }> = {
  "gws-mcp": { id: "srv-gws", slug: "gws-mcp", containerPort: 40000, githubRepoUrl: null },
  "slack-mcp": { id: "srv-slack", slug: "slack-mcp", containerPort: 40001, githubRepoUrl: null },
  "brevo-mcp": { id: "srv-brevo", slug: "brevo-mcp", containerPort: 40002, githubRepoUrl: null },
  "posthog-mcp": { id: "srv-posthog", slug: "posthog-mcp", containerPort: 40003, githubRepoUrl: null },
};
/** The registry's tool rows, by name: what the dispatch's read of a tool's
 * own row finds. A vendor's tool (`posthog__exec`) has none. */
const TOOL_ROWS = new Set(["gws-mcp__gmail_search", "slack-mcp__slack_channels_list", "brevo-mcp__account_get"]);
/** The slug the next call's server lookup is for, and the name its tool row
 * read is for, both set from the call's name. */
let lookingFor = "";
let calling = "";
const dbMock = {
  select: () => ({
    from: (table: unknown) => ({
      where: () => ({
        limit: async () => {
          if (table === tools) return TOOL_ROWS.has(calling) ? [{ schema: null, enabled: true }] : [];
          return SERVERS[lookingFor] ? [SERVERS[lookingFor]] : [];
        },
      }),
    }),
  }),
} as unknown as Database;
const poolMock = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;

async function connectedClient(surface?: "mcp" | "agent") {
  const server = createMcpServer("user-1", dbMock, poolMock, { surface });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = (name: string, args: Record<string, unknown> = {}) => {
    const slug = name.slice(0, name.indexOf("__"));
    lookingFor = slug === "posthog" ? "posthog-mcp" : slug;
    calling = name;
    return client.callTool({ name, arguments: args });
  };
  return { call };
}

const unknownServer = (slug: string) =>
  JSON.stringify({ content: [{ type: "text", text: `Unknown server: ${JSON.stringify(slug)}` }], isError: true });

const RESTRICTED = ["slack-mcp__slack_channels_list", "slack-mcp__anything", "brevo-mcp__account_get", "posthog__exec"];

beforeEach(() => {
  vi.clearAllMocks();
  isAdmin.mockResolvedValue(false);
  checkCallAllowance.mockResolvedValue({ allowed: true });
  resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: null });
  issueConnectLink.mockResolvedValue({ url: "https://gw.example.test/connect/x" });
  callPluginToolOnce.mockResolvedValue({ isError: false, content: [{ type: "text", text: "{}" }] });
  listUpstreamTools.mockResolvedValue([{ name: "exec", description: "", inputSchema: { type: "object" } }]);
  callUpstreamTool.mockResolvedValue({ content: [{ type: "text", text: "ran" }] });
});

describe("a restricted connector's tool at dispatch, for a user who is not staff", () => {
  it("answers exactly as a name with no registered server, byte for byte, the slug echoed", async () => {
    const { call } = await connectedClient();
    expect(JSON.stringify(await call("foo__x"))).toBe(unknownServer("foo"));
    for (const name of RESTRICTED) {
      const slug = name.slice(0, name.indexOf("__"));
      expect(JSON.stringify(await call(name)), name).toBe(unknownServer(slug));
    }
  });

  it("reaches nothing: no token, no connect link, no tracking, no plugin, no vendor", async () => {
    const { call } = await connectedClient();
    for (const name of RESTRICTED) await call(name, { command: "x", context: "y" });
    expect(resolveServiceToken).not.toHaveBeenCalled();
    expect(issueConnectLink).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(listUpstreamTools).not.toHaveBeenCalled();
    expect(callUpstreamTool).not.toHaveBeenCalled();
  });

  it("answers a capped user with the allowance message, as it answers a name with no registered server", async () => {
    checkCallAllowance.mockResolvedValue({ allowed: false, message: "You have used this month's calls." });
    const { call } = await connectedClient();
    const capped = JSON.stringify(await call("foo__x"));
    expect(capped).toContain("You have used this month's calls.");
    for (const name of RESTRICTED) expect(JSON.stringify(await call(name)), name).toBe(capped);
  });

  it("answers the agent's in-process server the same way", async () => {
    const { call } = await connectedClient("agent");
    expect(JSON.stringify(await call("slack-mcp__slack_channels_list"))).toBe(unknownServer("slack-mcp"));
    expect(callPluginToolOnce).not.toHaveBeenCalled();
  });
});

describe("a restricted connector's tool at dispatch, for staff", () => {
  it("is called", async () => {
    isAdmin.mockResolvedValue(true);
    const result = await (await connectedClient()).call("slack-mcp__slack_channels_list");
    expect(result.isError).toBeFalsy();
    expect(callPluginToolOnce).toHaveBeenCalledTimes(1);
  });

  it("is called for the vendor's tool, which has no registry row", async () => {
    isAdmin.mockResolvedValue(true);
    const result = await (await connectedClient()).call("posthog__exec", { command: "info project-get", context: "y" });
    expect(result.isError).toBeFalsy();
    expect(callUpstreamTool).toHaveBeenCalledTimes(1);
  });

  it("is an unknown tool under a name the registry holds no row for, and the plugin is not reached", async () => {
    isAdmin.mockResolvedValue(true);
    const result = await (await connectedClient()).call("slack-mcp__anything");
    expect(result).toEqual({ content: [{ type: "text", text: 'Unknown tool: "slack-mcp__anything"' }], isError: true });
    expect(resolveServiceToken).not.toHaveBeenCalled();
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
  });
});

describe("a public connector's tool at dispatch", () => {
  it("reads no role", async () => {
    const result = await (await connectedClient()).call("gws-mcp__gmail_search", { query: "x" });
    expect(result.isError).toBeFalsy();
    expect(isAdmin).not.toHaveBeenCalled();
  });
});

describe("list_connected_accounts", () => {
  const row = (connectorType: string, accountEmail: string) => ({
    id: `acc-${connectorType}`,
    connectorType,
    accountEmail,
    label: null,
    externalAccountId: null,
    isDefault: true,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    connectedAt: new Date("2026-01-01T00:00:00Z"),
    scopes: null,
    serviceConnectionId: `conn-${connectorType}`,
    lastRefreshError: null,
    refreshPermanentFailures: 0,
  });

  beforeEach(async () => {
    const { listConnectedAccounts } = await import("./connected-accounts");
    vi.mocked(listConnectedAccounts).mockResolvedValue([
      row("google-workspace", "person@example.com"),
      row("slack", "person-slack@example.com"),
    ] as never);
  });

  const listed = async () => {
    const result = await (await connectedClient()).call("list_connected_accounts");
    return JSON.parse((result.content as { text: string }[])[0].text) as Record<string, { email: string }[]>;
  };

  it("does not name a restricted service's account to a holder who is not staff", async () => {
    const accounts = await listed();
    expect(Object.keys(accounts)).toEqual(["google-workspace"]);
    expect(JSON.stringify(accounts)).not.toContain("person-slack@example.com");
  });

  it("leaves out the restricted account, and lists the rest, when the role cannot be read", async () => {
    isAdmin.mockRejectedValue(new Error("role read failed"));
    const result = await (await connectedClient()).call("list_connected_accounts");
    expect(result.isError).toBeFalsy();
    const accounts = JSON.parse((result.content as { text: string }[])[0].text) as Record<string, unknown>;
    expect(Object.keys(accounts)).toEqual(["google-workspace"]);
  });

  it("still errors on a call to a restricted tool when the role cannot be read", async () => {
    isAdmin.mockRejectedValue(new Error("role read failed"));
    // The gate rethrows: the call fails with the generic sentence, not as an
    // unknown server, and nothing is reached.
    const result = await (await connectedClient()).call("slack-mcp__slack_channels_list");
    expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: GENERIC_ERROR_MESSAGE }] });
    expect(callPluginToolOnce).not.toHaveBeenCalled();
  });

  it("names it to staff", async () => {
    isAdmin.mockResolvedValue(true);
    const accounts = await listed();
    expect(Object.keys(accounts)).toEqual(["google-workspace", "slack"]);
    expect(accounts.slack[0].email).toBe("person-slack@example.com");
  });
});

/* Four names side by side, for a user who is not staff: a restricted
 * connector's tool, a name with no registry row under that restricted slug,
 * a slug nobody registered, and a tool nobody registered under a public
 * slug. The first three must be indistinguishable: a hidden server is
 * answered at the server lookup, before any tool row is read, so the answer
 * says nothing about which of a restricted connector's names have rows. The
 * fourth is a different case on purpose: its server exists and is public, so
 * the gateway answers for the name itself, as an unknown tool, and the plugin
 * is not reached. */
describe("probe controls", () => {
  const HIDDEN = "slack-mcp__slack_channels_list";
  const HIDDEN_NO_ROW = "slack-mcp__anything";
  const UNREGISTERED_SLUG = "foo__x";
  const NO_SUCH_TOOL = "gws-mcp__no_such_tool";

  it("under the allowance: the hidden names and the unregistered slug are byte-identical; the missing tool is an unknown tool and reaches nothing", async () => {
    const { call } = await connectedClient();
    const hidden = JSON.stringify(await call(HIDDEN));
    const hiddenNoRow = JSON.stringify(await call(HIDDEN_NO_ROW));
    const unregistered = JSON.stringify(await call(UNREGISTERED_SLUG));
    const noSuchTool = await call(NO_SUCH_TOOL);
    expect(hidden.replace("slack-mcp", "SLUG")).toBe(unregistered.replace("foo", "SLUG"));
    expect(hidden).toBe(unknownServer("slack-mcp"));
    expect(hiddenNoRow).toBe(hidden);
    // The gateway's own answer, naming the whole name the caller sent.
    expect(noSuchTool).toEqual({ content: [{ type: "text", text: `Unknown tool: "${NO_SUCH_TOOL}"` }], isError: true });
    expect(resolveServiceToken).not.toHaveBeenCalled();
    expect(issueConnectLink).not.toHaveBeenCalled();
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
  });

  it("over the allowance: all four get the same allowance message", async () => {
    checkCallAllowance.mockResolvedValue({ allowed: false, message: "You have used this month's calls." });
    const { call } = await connectedClient();
    const hidden = JSON.stringify(await call(HIDDEN));
    const hiddenNoRow = JSON.stringify(await call(HIDDEN_NO_ROW));
    const unregistered = JSON.stringify(await call(UNREGISTERED_SLUG));
    const noSuchTool = JSON.stringify(await call(NO_SUCH_TOOL));
    expect(hidden).toContain("You have used this month's calls.");
    expect(hiddenNoRow).toBe(hidden);
    expect(unregistered).toBe(hidden);
    expect(noSuchTool).toBe(hidden);
    expect(callPluginToolOnce).not.toHaveBeenCalled();
  });
});
