import { beforeEach, describe, expect, it, vi } from "vitest";
import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { InMemoryStore } from "@mastra/core/storage";
import type { RequestContext } from "@mastra/core/request-context";
import { Memory } from "@mastra/memory";
import { handleChatStream } from "@mastra/ai-sdk";
import { MockLanguageModelV3 } from "ai/test";
import type { Database } from "@datatorag-mcp/db";
import { isRestricted } from "@/gateway/access/visibility";

/**
 * The SCRUM-188 boundary suite: the agent resolves its tools as an ordinary
 * in-process client of the gateway's own MCP, and the properties that make
 * that safe are asserted at the boundary the model actually sees.
 *
 * Three claims, each of which has been proven ABLE TO FAIL (the write gate
 * by deliberate sabotage of requireApprovalFor, the metering claim by its
 * construction below):
 *
 *  1. Every tool arrives with an approval requirement, fail-closed.
 *  2. One tool call is ONE event, emitted at the MCP layer with the agent's
 *     client identity — the agent layer emits nothing of its own.
 *  3. A request that cannot say who it is gets no tools at all.
 *
 * (Two suites this file replaces documented the deleted architecture: the
 * per-user HTTP plugin-client sessions, and the agent-side metering that
 * SCRUM-188 removes. Their contracts are gone by design, not lost.)
 */

const trackToolCall = vi.fn().mockResolvedValue(undefined);
// SCRUM-303: three built-ins are admin-only, so what the agent is served
// depends on who is asking. This suite lists as an ADMIN, which exercises
// the whole registry and makes the approval-parity assertions below cover
// every entry. The non-admin case is asserted on its own, further down.
vi.mock("@/gateway/admin", () => ({ isAdmin: vi.fn().mockResolvedValue(true) }));

const trackSkillCallHeld = vi.fn().mockResolvedValue(undefined);
const trackUnapprovedCall = vi.fn().mockResolvedValue(undefined);
vi.mock("@/gateway/track", () => ({
  trackToolCall: (...args: unknown[]) => trackToolCall(...args),
  trackConnectCardShown: vi.fn(),
  trackSkillCallHeld: (...args: unknown[]) => trackSkillCallHeld(...args),
  trackUnapprovedCall: (...args: unknown[]) => trackUnapprovedCall(...args),
}));
vi.mock("@/gateway/mcp-analytics", () => ({
  trackMcpToolsListed: vi.fn().mockResolvedValue(undefined),
}));
const listUserToolRows = vi.fn();
vi.mock("@/gateway/user-tools", () => ({
  listUserToolRows: (...args: unknown[]) => listUserToolRows(...args),
  buildPluginServerUrl: () => "http://127.0.0.1:40000/mcp",
  callPluginToolOnce: vi.fn().mockResolvedValue({
    content: [{ type: "text", text: "plugin ok" }],
  }),
}));
vi.mock("@/gateway/billing/enforce", () => ({
  checkCallAllowance: vi.fn().mockResolvedValue({ allowed: true }),
}));
vi.mock("@/gateway/service-token", () => ({
  PLUGIN_SERVICE_MAP: { "gws-mcp": "google-workspace" },
  pluginContextHeaders: () => ({}),
  resolveServiceToken: vi.fn().mockResolvedValue({
    token: "tok",
    accountEmail: "user@example.com",
    scopes: null,
  }),
}));
const listConnectedAccounts = vi.fn();
vi.mock("@/gateway/connected-accounts", () => ({
  listConnectedAccounts: (...args: unknown[]) => listConnectedAccounts(...args),
  accountsGrantingScope: vi.fn().mockResolvedValue([]),
  disconnectService: vi.fn(),
}));
// The sign-in address a skill run counts among the user's own.
const resolveUserEmail = vi.fn();
vi.mock("@/gateway/user-email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/user-email")>()),
  resolveUserEmail: (...args: unknown[]) => resolveUserEmail(...args),
}));
// The real decision, watched: which calls it was asked about, and with whose
// addresses.
vi.mock("./skill-run-gate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./skill-run-gate")>();
  return {
    ...actual,
    skillRunNeedsPerson: vi.fn(actual.skillRunNeedsPerson),
    // The switch for a watched skill run's approval card, set per test.
    skillRunApprovalCardOn: vi.fn(actual.skillRunApprovalCardOn),
  };
});

// SCRUM-366: which services request_connection may offer.
const launchedServiceIds = vi.fn();
vi.mock("@/gateway/service-launch", () => ({
  launchedServiceIds: (...args: unknown[]) => launchedServiceIds(...args),
  // Per user since SCRUM-468; for the services here, the launch gate.
  offeredServiceIdsFor: (db: unknown) => launchedServiceIds(db),
}));

const selectLimit = vi.fn();
const dbMock = {
  select: () => ({ from: () => ({ where: () => ({ limit: selectLimit }) }) }),
} as unknown as Database;
vi.mock("@/lib/db", () => ({ getDb: () => dbMock }));

const {
  resolveUserPluginTools,
  ALREADY_DISPATCHED_CALL_MESSAGE,
  APPROVED_CALL_RUNS_KEY,
  APPROVED_CALLS_KEY,
  UNAPPROVED_CALL_MESSAGE,
  SKILL_RUN_ATTENDED_KEY,
  SKILL_RUN_CONTEXT_KEY,
  SKILL_TOOL_COUNT_KEY,
  SKILL_BUILTIN_COUNT_KEY,
  buildPluginRequestContext,
  requireApprovalFor,
  AGENT_CLIENT_NAME,
  WEB_OAUTH_CLIENT_ID,
} = await import("./client");
const { BUILT_IN_TOOLS } = await import("@/gateway/mcp-server");
const needsPerson = vi.mocked((await import("./skill-run-gate")).skillRunNeedsPerson);
const cardOn = vi.mocked((await import("./skill-run-gate")).skillRunApprovalCardOn);
const { heldForApprovalResult } = await import("@/gateway/held-for-approval");
const callPluginToolOnce = vi.mocked((await import("@/gateway/user-tools")).callPluginToolOnce);
const disconnectService = vi.mocked((await import("@/gateway/connected-accounts")).disconnectService);
const { resetRunRegistry } = await import("@/gateway/playground/run-registry");

/** The runs a request's approved calls were approved under, as the chat
 * route puts them beside the calls. Each call under the one run, unless a
 * test names the run of each. */
const approvedUnder = (calls: Iterable<string>, run: string = "run-1") =>
  new Map([...calls].map((id) => [id, new Set([run])]));

type ResolvedTool = {
  requireApproval?: boolean;
  execute?: (input: unknown) => Promise<unknown>;
  providerOptions?: unknown;
};

beforeEach(() => {
  // The record of dispatched calls is the process's: each test starts from none.
  resetRunRegistry();
  launchedServiceIds.mockReset();
  launchedServiceIds.mockResolvedValue(new Set(["google-workspace", "atlassian"]));
  trackToolCall.mockClear();
  trackSkillCallHeld.mockClear();
  needsPerson.mockClear();
  // Off, as it is by default, unless a test turns it on.
  cardOn.mockReset();
  cardOn.mockReturnValue(false);
  listConnectedAccounts.mockReset();
  listConnectedAccounts.mockResolvedValue([]);
  resolveUserEmail.mockReset();
  resolveUserEmail.mockResolvedValue(null);
  trackUnapprovedCall.mockClear();
  callPluginToolOnce.mockClear();
  disconnectService.mockReset();
  selectLimit.mockReset();
  listUserToolRows.mockReset();
  // The registry the MCP server lists: one read, one write, one name the
  // classifier has never seen. Fail-closed means the stranger is gated.
  listUserToolRows.mockResolvedValue([
    {
      namespacedName: "gws-mcp__gmail_search",
      name: "gmail_search",
      description: "read",
      schema: { type: "object", properties: {} },
      requiredService: "google-workspace",
    },
    {
      namespacedName: "gws-mcp__gmail_send",
      name: "gmail_send",
      description: "write",
      schema: { type: "object", properties: {} },
      requiredService: "google-workspace",
    },
    {
      namespacedName: "gws-mcp__totally_new_tool",
      name: "totally_new_tool",
      description: "unknown to the classifier",
      schema: { type: "object", properties: {} },
      requiredService: "google-workspace",
    },
  ]);
  // The mcpServers row CallTool resolves the slug against.
  selectLimit.mockResolvedValue([
    { id: "srv-1", slug: "gws-mcp", containerPort: 40000, githubRepoUrl: null },
  ]);
});

async function resolve() {
  const requestContext = buildPluginRequestContext({ userId: "user-1" });
  return (await resolveUserPluginTools({ requestContext })) as Record<
    string,
    ResolvedTool
  >;
}

describe("the approval boundary (SCRUM-188)", () => {
  it("every tool the model can see carries an approval requirement, fail-closed", async () => {
    // The scrape tools (SCRUM-510) are served only when configured; this
    // configures them, so they are held to their declared approval too.
    vi.stubEnv("APIFY_API_TOKEN", "test-token-not-real");
    vi.stubEnv("SCRAPE_HOST_HASH_KEY", "k".repeat(64));
    const tools = await resolve().finally(() => vi.unstubAllEnvs());
    // A scrape spends money on every run, so the agent asks first.
    expect(tools.scrape_fetch!.requireApproval).toBe(true);
    expect(tools.scrape_result!.requireApproval).toBe(false);

    // Plugin tools: read unprompted, write gated, stranger gated.
    expect(tools["gws-mcp__gmail_search"]!.requireApproval).toBe(false);
    expect(tools["gws-mcp__gmail_send"]!.requireApproval).toBe(true);
    expect(tools["gws-mcp__totally_new_tool"]!.requireApproval).toBe(true);

    // Built-ins arrive through the same listing with their DECLARED value,
    // all but those served to MCP clients only (SCRUM-466).
    for (const entry of BUILT_IN_TOOLS.filter((t) => !t.surfaces || t.surfaces.includes("agent"))) {
      const tool = tools[entry.definition.name];
      expect(tool, `built-in ${entry.definition.name} must be listed`).toBeDefined();
      expect(tool!.requireApproval).toBe(entry.approval === "write");
    }

    // The three surviving Mastra tools bypass the wrapper by construction,
    // so their DECLARED approvals are asserted here too, not assumed.
    expect(tools.request_connection!.requireApproval).toBe(false);
    expect(tools.show_mcp_config!.requireApproval).toBe(false);
    expect(tools.disconnect_service!.requireApproval).toBe(true);

    // And the whole surface is covered: nothing reaches the model without
    // a boolean on it.
    for (const [name, tool] of Object.entries(tools)) {
      expect(typeof tool.requireApproval, `${name} must carry an approval`).toBe(
        "boolean"
      );
    }
  });

  it("declares an approval on every BUILT_IN_TOOLS entry — the parity pin", () => {
    for (const entry of BUILT_IN_TOOLS) {
      expect(
        entry.approval === "read" || entry.approval === "write",
        `${entry.definition.name} must declare approval`
      ).toBe(true);
    }
  });

  it("classifies by declaration first, name second, fail-closed last", () => {
    expect(requireApprovalFor("echo")).toBe(false); // declared read
    expect(requireApprovalFor("gws-mcp__gmail_search")).toBe(false); // known read
    expect(requireApprovalFor("gws-mcp__gmail_send")).toBe(true); // write verb
    expect(requireApprovalFor("never_seen_before")).toBe(true); // fail closed
  });
});

describe("one call, one event, at the MCP layer (SCRUM-188/189)", () => {
  it("a tool call through the agent emits exactly one event, carrying the agent's client identity", async () => {
    const tools = await resolve();

    const result = await tools.echo!.execute!({ message: "hi" });

    // Exactly one emission for one call — the agent layer added none of its
    // own. The event is the MCP layer's, and it names the caller.
    expect(trackToolCall).toHaveBeenCalledTimes(1);
    const [, props] = trackToolCall.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(props.clientName).toBe(AGENT_CLIENT_NAME);
    expect(props.clientId).toBe(WEB_OAUTH_CLIENT_ID);
    // SCRUM-255: the server stamps the surface it was built with.
    expect((props.outcome as { source: string }).source).toBe("agent");
    expect(JSON.stringify(result)).toContain("hi");
  });

  it("a plugin tool call also emits exactly once, from the MCP layer", async () => {
    const tools = await resolve();

    await tools["gws-mcp__gmail_search"]!.execute!({});

    expect(trackToolCall).toHaveBeenCalledTimes(1);
    const [, props] = trackToolCall.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(props.toolName).toBe("gws-mcp__gmail_search");
    expect(props.clientName).toBe(AGENT_CLIENT_NAME);
  });
});

describe("identity and shape", () => {
  it("resolves no tools at all when the request cannot say who it is", async () => {
    const requestContext = buildPluginRequestContext({ userId: "" });
    const tools = await resolveUserPluginTools({ requestContext });
    expect(tools).toEqual({});
  });

  it("keeps namespaced tool names intact and marks only the last MCP tool as the cache breakpoint", async () => {
    const tools = await resolve();
    const names = Object.keys(tools);
    expect(names).toContain("gws-mcp__gmail_send");

    // The breakpoint sits on the last MCP-listed tool (built-ins come after
    // plugin tools in the server's listing), and the introspection tools
    // that follow carry none — the invariant block ends where the cache
    // marker sits.
    const marked = Object.entries(tools)
      .filter(([, t]) => t.providerOptions !== undefined)
      .map(([name]) => name);
    expect(marked).toEqual(["echo"]);
  });
});

/* SCRUM-238: a skill run sees the tools its skill names plus the gateway's
 * built-ins, nothing else. A chat turn sees everything the user's services
 * provide, as before. The published morning-brief names gmail_search and
 * gmail_send and not the stranger in the fixture registry. */
describe("a skill run sees its own tools (SCRUM-238)", () => {
  it("keeps only the skill's named tools and the read-only built-ins on a skill run (SCRUM-376)", async () => {
    const requestContext = buildPluginRequestContext({ userId: "user-1" });
    requestContext.set(SKILL_RUN_CONTEXT_KEY, "morning-brief");
    const tools = (await resolveUserPluginTools({ requestContext })) as Record<string, ResolvedTool>;
    const names = Object.keys(tools);
    expect(names).toContain("gws-mcp__gmail_search");
    expect(names).toContain("gws-mcp__gmail_send");
    expect(names).not.toContain("gws-mcp__totally_new_tool");
    // SCRUM-376: the built-ins that declare a read for everyone, and none of
    // the rest, even though this suite resolves as an admin.
    for (const b of BUILT_IN_TOOLS) {
      const allowed = b.approval === "read" && !isRestricted(b) && !b.attended && (!b.surfaces || b.surfaces.includes("agent"));
      expect(names.includes(b.definition.name), b.definition.name).toBe(allowed);
    }
    expect(names).not.toContain("disconnect_service");
    // SCRUM-420: nobody is in a skill run to click a link, so the tools
    // that need a person are not there. Not vacuous: one such tool exists.
    const attended = BUILT_IN_TOOLS.filter((t) => t.attended).map((t) => t.definition.name);
    expect(attended).toContain("file_download_link");
    for (const name of attended) expect(names).not.toContain(name);
  });

  it("offers the download link on an ordinary turn, as a write that asks first", async () => {
    const tools = await resolve();
    expect(Object.keys(tools)).toContain("file_download_link");
  });

  it("offers every tool on an ordinary turn", async () => {
    const tools = await resolve();
    expect(Object.keys(tools)).toEqual(
      expect.arrayContaining(["gws-mcp__gmail_search", "gws-mcp__gmail_send", "gws-mcp__totally_new_tool"])
    );
  });

  it("does not offer the admin-only built-ins to a non-admin", async () => {
    // The agent is an in-process client of the same server, so it inherits
    // the visibility filter rather than having one of its own. Proven by
    // flipping the role for one resolve, since the suite otherwise runs as
    // an admin to cover every entry.
    const { isAdmin } = await import("@/gateway/admin");
    vi.mocked(isAdmin).mockResolvedValueOnce(false);
    const names = Object.keys(await resolve());
    expect(names).not.toContain("tests_run");
    expect(names).toContain("echo");
  });

  it("offers only the built-ins when the slug names no skill", async () => {
    const requestContext = buildPluginRequestContext({ userId: "user-1" });
    requestContext.set(SKILL_RUN_CONTEXT_KEY, "no-such-skill");
    const tools = (await resolveUserPluginTools({ requestContext })) as Record<string, ResolvedTool>;
    const names = Object.keys(tools);
    expect(names.filter((n) => n.includes("__"))).toEqual([]);
    for (const b of BUILT_IN_TOOLS) {
      const allowed = b.approval === "read" && !isRestricted(b) && !b.attended && (!b.surfaces || b.surfaces.includes("agent"));
      expect(names.includes(b.definition.name), b.definition.name).toBe(allowed);
    }
  });
});

/* SCRUM-255: the number SCRUM-238 exists to reduce is written down where it
 * is decided, so the generation telemetry can carry it. */
describe("the model-facing tool count (SCRUM-255)", () => {
  it("a skill run records how many tools the model was handed, and how many were built-ins", async () => {
    const requestContext = buildPluginRequestContext({ userId: "user-1" });
    requestContext.set(SKILL_RUN_CONTEXT_KEY, "morning-brief");
    const tools = (await resolveUserPluginTools({ requestContext })) as Record<string, ResolvedTool>;
    const names = Object.keys(tools);
    const connectorTools = names.filter((n) => n.includes("__"));
    // The count is the set the model is handed: the skill's two connector
    // tools plus the gateway tools a skill run may have (the read-only
    // built-ins and the introspection tools that ask nothing, SCRUM-376), and
    // the built-in count is everything without a namespace.
    expect(connectorTools).toHaveLength(2);
    expect(names.length).toBeGreaterThan(2);
    expect(requestContext.get(SKILL_TOOL_COUNT_KEY)).toBe(names.length);
    expect(requestContext.get(SKILL_BUILTIN_COUNT_KEY)).toBe(names.length - 2);
  });

  it("an ordinary turn records nothing", async () => {
    const requestContext = buildPluginRequestContext({ userId: "user-1" });
    await resolveUserPluginTools({ requestContext });
    expect(requestContext.get(SKILL_TOOL_COUNT_KEY)).toBeUndefined();
    expect(requestContext.get(SKILL_BUILTIN_COUNT_KEY)).toBeUndefined();
  });
});

/* SCRUM-366: the agent is handed request_connection built from the launched
 * set, read once per resolve from the registry, so it never names Notion to
 * the model before Notion's server row is active. */
describe("request_connection and the launch gate (SCRUM-366)", () => {
  type WithSchema = { inputSchema: { safeParse: (v: unknown) => { success: boolean } } };

  it("does not accept notion while it has not launched", async () => {
    const tools = (await resolve()) as unknown as Record<string, WithSchema>;
    expect(launchedServiceIds).toHaveBeenCalledWith(dbMock);
    const schema = tools.request_connection.inputSchema;
    expect(schema.safeParse({ service: "notion" }).success).toBe(false);
    expect(schema.safeParse({ service: "atlassian" }).success).toBe(true);
  });

  it("accepts notion once launched", async () => {
    launchedServiceIds.mockResolvedValue(new Set(["google-workspace", "atlassian", "notion"]));
    const tools = (await resolve()) as unknown as Record<string, WithSchema>;
    expect(tools.request_connection.inputSchema.safeParse({ service: "notion" }).success).toBe(true);
  });
});

/* A skill run does not reach other people on its own. The resolver reads the
 * user's own addresses once for the request, and the wrapper refuses a call
 * that names anyone else before it reaches the MCP layer. Whether a call
 * crossed is read from the MCP layer's one event per call. */
describe("a skill run and the user's own addresses", () => {
  const SEND = "gws-mcp__gmail_send";

  async function resolveSkillRun() {
    const requestContext = buildPluginRequestContext({ userId: "user-1" });
    requestContext.set(SKILL_RUN_CONTEXT_KEY, "morning-brief");
    return (await resolveUserPluginTools({ requestContext })) as Record<string, ResolvedTool>;
  }

  function signedInWithTwoAccounts() {
    listConnectedAccounts.mockResolvedValue([
      { accountEmail: "Me@Example.com" },
      { accountEmail: "work@example.test" },
    ]);
    resolveUserEmail.mockResolvedValue("SignIn@example.com");
  }

  it("builds the set once per request, from the connected accounts and the sign-in address", async () => {
    signedInWithTwoAccounts();
    const tools = await resolveSkillRun();
    expect(listConnectedAccounts.mock.calls).toEqual([[dbMock, "user-1"]]);
    expect(resolveUserEmail.mock.calls).toEqual([[dbMock, "user-1"]]);

    await tools[SEND]!.execute!({ to: "other@example.test", subject: "s", body: "b" });
    await tools[SEND]!.execute!({ to: "another@example.test", subject: "s", body: "b" });

    // Two calls later it is still the one read, and the same set.
    expect(listConnectedAccounts).toHaveBeenCalledTimes(1);
    expect(resolveUserEmail).toHaveBeenCalledTimes(1);
    expect(needsPerson).toHaveBeenCalledTimes(2);
    for (const call of needsPerson.mock.calls) {
      expect(call[2]).toEqual(new Set(["me@example.com", "work@example.test", "signin@example.com"]));
    }
  });

  it("a send to someone else never reaches the MCP layer, and one event names the tool and the skill and nothing else", async () => {
    signedInWithTwoAccounts();
    const tools = await resolveSkillRun();

    const result = await tools[SEND]!.execute!({ to: "other@example.test", subject: "Hello", body: "A note." });

    expect(result).toEqual(heldForApprovalResult());
    expect(trackToolCall).not.toHaveBeenCalled();
    expect(trackSkillCallHeld.mock.calls).toEqual([["user-1", { tool: SEND, skill: "morning-brief" }]]);
  });

  it("a send to one of the user's own addresses reaches the MCP layer, and no event says held", async () => {
    signedInWithTwoAccounts();
    const tools = await resolveSkillRun();

    await tools[SEND]!.execute!({ to: "WORK@example.test, signin@example.com", subject: "Your brief", body: "Today." });

    expect(trackToolCall).toHaveBeenCalledTimes(1);
    const [, props] = trackToolCall.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(props.toolName).toBe(SEND);
    expect(trackSkillCallHeld).not.toHaveBeenCalled();
  });

  it("an account read that throws gives the empty set: the run keeps its tools, and every send is refused", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    listConnectedAccounts.mockRejectedValue(new Error("database unavailable"));
    resolveUserEmail.mockResolvedValue("signin@example.com");

    const tools = await resolveSkillRun();
    expect(Object.keys(tools)).toContain(SEND);
    const result = await tools[SEND]!.execute!({ to: "signin@example.com", subject: "s", body: "b" });

    expect(result).toEqual(heldForApprovalResult());
    expect(needsPerson.mock.calls[0]![2]).toEqual(new Set());
    expect(trackToolCall).not.toHaveBeenCalled();
    // A read still runs.
    await tools["gws-mcp__gmail_search"]!.execute!({});
    expect(trackToolCall).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("a sign-in address that cannot be read leaves the accounts' addresses, and nothing more", async () => {
    listConnectedAccounts.mockResolvedValue([{ accountEmail: "me@example.com" }]);
    resolveUserEmail.mockResolvedValue(null);
    const tools = await resolveSkillRun();
    await tools[SEND]!.execute!({ to: "me@example.com", subject: "s", body: "b" });
    expect(needsPerson.mock.calls[0]![2]).toEqual(new Set(["me@example.com"]));
    expect(trackToolCall).toHaveBeenCalledTimes(1);
  });

  it("an ordinary turn reads neither, and never consults the decision", async () => {
    signedInWithTwoAccounts();
    const requestContext = buildPluginRequestContext({ userId: "user-1" });
    requestContext.set(APPROVED_CALLS_KEY, new Set(["call-1"]));
    requestContext.set(APPROVED_CALL_RUNS_KEY, approvedUnder(["call-1"]));
    const tools = (await resolveUserPluginTools({ requestContext })) as unknown as Record<
      string,
      { requireApproval?: unknown; execute: (input: unknown, ctx?: unknown) => Promise<unknown> }
    >;
    expect(listConnectedAccounts).not.toHaveBeenCalled();
    expect(resolveUserEmail).not.toHaveBeenCalled();
    expect(tools[SEND]!.requireApproval).toBe(true);

    // Approved by the user in this request, the send crosses to the MCP layer
    // as it always has.
    await tools[SEND]!.execute({ to: "other@example.test", subject: "Hello", body: "A note." }, { toolCallId: "call-1", requestContext });
    expect(trackToolCall).toHaveBeenCalledTimes(1);
    expect(needsPerson).not.toHaveBeenCalled();
    expect(trackSkillCallHeld).not.toHaveBeenCalled();
  });
});

/* Whether a skill run asks a person or refuses is two things together: the
 * key only the chat route sets on the request context, and the one switch.
 * A scheduled run sets no key, so it refuses whatever the switch says. */
describe("a skill run and who is watching it", () => {
  const SEND = "gws-mcp__gmail_send";
  const SEARCH = "gws-mcp__gmail_search";
  const OTHER = { to: "other@example.test", subject: "Hello", body: "A note." };
  type Asking = {
    requireApproval?: unknown;
    execute: (input: unknown, ctx?: unknown) => Promise<unknown>;
  };

  async function resolveSkillRun(attended?: unknown) {
    listConnectedAccounts.mockResolvedValue([{ accountEmail: "me@example.com" }]);
    const requestContext = buildPluginRequestContext({ userId: "user-1" });
    requestContext.set(SKILL_RUN_CONTEXT_KEY, "morning-brief");
    if (attended !== undefined) requestContext.set(SKILL_RUN_ATTENDED_KEY, attended);
    const tools = (await resolveUserPluginTools({ requestContext })) as unknown as Record<string, Asking>;
    return { tools, requestContext };
  }

  async function expectRefuses(tools: Record<string, Asking>) {
    expect(tools[SEND]!.requireApproval).toBe(false);
    expect(tools[SEARCH]!.requireApproval).toBe(false);
    expect(await tools[SEND]!.execute(OTHER)).toEqual(heldForApprovalResult());
    expect(trackToolCall).not.toHaveBeenCalled();
    expect(trackSkillCallHeld.mock.calls).toEqual([["user-1", { tool: SEND, skill: "morning-brief" }]]);
    // Nobody was asked, so this is the run's own rule, not a missing approval.
    expect(trackUnapprovedCall).not.toHaveBeenCalled();
  }

  it("watched, with the switch on: each tool asks per call, and a call the person approved crosses with no event at all", async () => {
    cardOn.mockReturnValue(true);
    const { tools, requestContext } = await resolveSkillRun(true);

    const ask = tools[SEND]!.requireApproval as (input: unknown) => boolean;
    expect(typeof ask).toBe("function");
    expect(ask(OTHER)).toBe(true);
    expect(ask({ to: "me@example.com", subject: "s", body: "b" })).toBe(false);
    expect((tools[SEARCH]!.requireApproval as (input: unknown) => boolean)({ query: "is:unread" })).toBe(false);

    // The answer leg: the route names the call the person approved.
    requestContext.set(APPROVED_CALLS_KEY, new Set(["call-1"]));
    requestContext.set(APPROVED_CALL_RUNS_KEY, approvedUnder(["call-1"]));
    await tools[SEND]!.execute(OTHER, { toolCallId: "call-1", requestContext });
    expect(trackToolCall).toHaveBeenCalledTimes(1);
    expect((trackToolCall.mock.calls[0] as [unknown, { toolName: string }])[1].toolName).toBe(SEND);
    expect(trackSkillCallHeld).not.toHaveBeenCalled();
    expect(trackUnapprovedCall).not.toHaveBeenCalled();

    // A call nobody approved is refused as it is on an ordinary turn: the
    // run asked, so this is a call with no approval, not one held by rule.
    expect(await tools[SEND]!.execute(OTHER, { toolCallId: "call-2", requestContext })).toEqual({
      content: [{ type: "text", text: UNAPPROVED_CALL_MESSAGE }],
      isError: true,
    });
    expect(trackToolCall).toHaveBeenCalledTimes(1);
    expect(trackUnapprovedCall.mock.calls).toEqual([["user-1", SEND, "not_approved"]]);
    expect(trackSkillCallHeld).not.toHaveBeenCalled();

    // What needs nobody runs with no approval: a send to the user, a read.
    await tools[SEND]!.execute({ to: "me@example.com", subject: "s", body: "b" }, { toolCallId: "call-3", requestContext });
    await tools[SEARCH]!.execute({ query: "is:unread" }, { toolCallId: "call-4", requestContext });
    expect(trackToolCall).toHaveBeenCalledTimes(3);
    expect(trackUnapprovedCall).toHaveBeenCalledTimes(1);
  });

  it("watched, with the switch on: a call the gate dispatched before is refused, and its event says so", async () => {
    cardOn.mockReturnValue(true);
    const { tools, requestContext } = await resolveSkillRun(true);
    requestContext.set(APPROVED_CALLS_KEY, new Set(["call-1"]));
    requestContext.set(APPROVED_CALL_RUNS_KEY, approvedUnder(["call-1"]));
    await tools[SEND]!.execute(OTHER, { toolCallId: "call-1", requestContext });
    expect(trackToolCall).toHaveBeenCalledTimes(1);
    expect(trackUnapprovedCall).not.toHaveBeenCalled();

    // The same call of the same run, under an approval of its own.
    requestContext.set(APPROVED_CALLS_KEY, new Set(["call-1"]));
    expect(await tools[SEND]!.execute(OTHER, { toolCallId: "call-1", requestContext })).toEqual({
      content: [{ type: "text", text: ALREADY_DISPATCHED_CALL_MESSAGE }],
      isError: true,
    });

    expect(trackToolCall).toHaveBeenCalledTimes(1);
    expect(trackUnapprovedCall.mock.calls).toEqual([["user-1", SEND, "already_dispatched"]]);
    expect(trackSkillCallHeld).not.toHaveBeenCalled();
  });

  it("watched, with the switch off: the run refuses", async () => {
    const { tools } = await resolveSkillRun(true);
    await expectRefuses(tools);
  });

  it("with no key, the path a scheduled run takes: the run refuses whatever the switch says", async () => {
    cardOn.mockReturnValue(true);
    const { tools } = await resolveSkillRun();
    await expectRefuses(tools);
    // Nobody is there, so the switch is not even read.
    expect(cardOn).not.toHaveBeenCalled();
  });

  it("only the value the chat route sets counts as someone watching", async () => {
    cardOn.mockReturnValue(true);
    for (const value of ["true", 1, {}, false]) {
      const { tools } = await resolveSkillRun(value);
      expect(tools[SEND]!.requireApproval, String(value)).toBe(false);
    }
  });

  it("the key on an ordinary turn changes nothing", async () => {
    cardOn.mockReturnValue(true);
    const requestContext = buildPluginRequestContext({ userId: "user-1" });
    requestContext.set(SKILL_RUN_ATTENDED_KEY, true);
    const tools = (await resolveUserPluginTools({ requestContext })) as Record<string, ResolvedTool>;
    expect(tools[SEND]!.requireApproval).toBe(true);
    expect(tools[SEARCH]!.requireApproval).toBe(false);
    expect(Object.keys(tools)).toContain("gws-mcp__totally_new_tool");
    expect(needsPerson).not.toHaveBeenCalled();
  });
});

/* A tool that asks for approval is dispatched only for a call the user
 * approved in this request. The check sits on the set of tools the model is
 * handed, plugin tools, built-ins and the account tools alike, so a gated
 * call that was not approved in this request is refused, whatever the
 * runtime decided. Whether a call crossed is read past the agent layer: the
 * plugin call, the MCP layer's one event per call, the account change. */
describe("a gated call runs only with an approval this request verified", () => {
  const SEND = "gws-mcp__gmail_send";
  const SEARCH = "gws-mcp__gmail_search";
  const REFUSAL = { content: [{ type: "text", text: UNAPPROVED_CALL_MESSAGE }], isError: true };
  type Callable = {
    requireApproval?: unknown;
    execute: (input: unknown, ctx?: unknown) => Promise<unknown>;
  };

  /** One request: its context, with the approvals it verified when given. */
  async function request(approved?: ReadonlySet<string>, skill?: string) {
    const requestContext = buildPluginRequestContext({ userId: "user-1" });
    if (approved) requestContext.set(APPROVED_CALLS_KEY, approved);
    if (approved) requestContext.set(APPROVED_CALL_RUNS_KEY, approvedUnder(approved));
    if (skill) requestContext.set(SKILL_RUN_CONTEXT_KEY, skill);
    const tools = (await resolveUserPluginTools({ requestContext })) as unknown as Record<string, Callable>;
    return { tools, requestContext };
  }

  it("every tool that asks for approval refuses a call nobody approved, and nothing crosses", async () => {
    const { tools, requestContext } = await request();
    const gated = Object.keys(tools).filter((name) => tools[name]!.requireApproval !== false);
    // A plugin write, a name the classifier has never seen, a built-in that
    // writes, and the account tool that declares its own approval.
    expect(gated).toEqual(expect.arrayContaining([SEND, "gws-mcp__totally_new_tool", "file_download_link", "disconnect_service"]));

    for (const name of gated) {
      expect(await tools[name]!.execute({}, { toolCallId: `call-${name}`, requestContext }), name).toEqual(REFUSAL);
      expect(await tools[name]!.execute({}), name).toEqual(REFUSAL);
    }

    expect(trackToolCall).not.toHaveBeenCalled();
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(disconnectService).not.toHaveBeenCalled();
    // One event per refusal: who, the tool's listed name, and the rule that
    // refused the call. Nothing else.
    expect(trackUnapprovedCall.mock.calls).toEqual(
      gated.flatMap((name) => [["user-1", name, "not_approved"], ["user-1", name, "not_approved"]])
    );
  });

  it("a call the gate dispatched before is refused, nothing crosses for it, and its event says so", async () => {
    const { tools, requestContext } = await request(new Set(["call-1"]));
    const args = { to: "ana@example.com", subject: "Hello", body: "A note." };
    await tools[SEND]!.execute(args, { toolCallId: "call-1", requestContext });
    expect(callPluginToolOnce).toHaveBeenCalledTimes(1);
    expect(trackUnapprovedCall).not.toHaveBeenCalled();

    // The same call of the same run, under an approval of its own.
    requestContext.set(APPROVED_CALLS_KEY, new Set(["call-1"]));
    expect(await tools[SEND]!.execute(args, { toolCallId: "call-1", requestContext })).toEqual({
      content: [{ type: "text", text: ALREADY_DISPATCHED_CALL_MESSAGE }],
      isError: true,
    });

    expect(callPluginToolOnce).toHaveBeenCalledTimes(1);
    expect(trackToolCall).toHaveBeenCalledTimes(1);
    expect(trackUnapprovedCall.mock.calls).toEqual([["user-1", SEND, "already_dispatched"]]);
  });

  it("a tool that asks for nothing runs as it always has", async () => {
    const { tools } = await request();
    await tools[SEARCH]!.execute({ query: "is:unread" });
    await tools.echo!.execute({ message: "hi" });
    expect(trackToolCall).toHaveBeenCalledTimes(2);
    expect(trackUnapprovedCall).not.toHaveBeenCalled();
  });

  it("a call the user approved in this request crosses once, with exactly its arguments", async () => {
    const { tools, requestContext } = await request(new Set(["call-1"]));
    const args = { to: "ana@example.com", subject: "Hello", body: "A note." };

    await tools[SEND]!.execute(args, { toolCallId: "call-1", requestContext });

    expect(callPluginToolOnce).toHaveBeenCalledTimes(1);
    expect(callPluginToolOnce.mock.calls[0]![0]).toMatchObject({ toolName: "gmail_send", args });
    expect(trackToolCall).toHaveBeenCalledTimes(1);
    expect(trackUnapprovedCall).not.toHaveBeenCalled();

    // The same approval does not cover the next call.
    expect(await tools[SEND]!.execute(args, { toolCallId: "call-2", requestContext })).toEqual(REFUSAL);
    expect(callPluginToolOnce).toHaveBeenCalledTimes(1);
  });

  it("the account tool that declares its own approval is held to the same check", async () => {
    disconnectService.mockResolvedValue({ disconnected: 1 });
    const { tools, requestContext } = await request(new Set(["call-1"]));

    expect(await tools.disconnect_service!.execute({ service: "atlassian" }, { toolCallId: "call-9", requestContext })).toEqual(REFUSAL);
    expect(disconnectService).not.toHaveBeenCalled();

    const done = await tools.disconnect_service!.execute({ service: "atlassian" }, { toolCallId: "call-1", requestContext });
    expect(done).toMatchObject({ service: "atlassian", disconnected: 1 });
    expect(disconnectService).toHaveBeenCalledTimes(1);
    expect(disconnectService.mock.calls[0]!.slice(1)).toEqual(["user-1", "atlassian", "agent_tool"]);
  });

  it("a skill run nobody is watching is not held to approvals: it asks for nothing, and refuses by its own rule", async () => {
    listConnectedAccounts.mockResolvedValue([{ accountEmail: "me@example.com" }]);
    const { tools } = await request(undefined, "morning-brief");
    expect(tools[SEND]!.requireApproval).toBe(false);

    // A send to the user crosses with no approval.
    await tools[SEND]!.execute({ to: "me@example.com", subject: "s", body: "b" });
    expect(callPluginToolOnce).toHaveBeenCalledTimes(1);

    // A send to someone else is held by the run's rule, in the rule's words.
    expect(await tools[SEND]!.execute({ to: "ana@example.com", subject: "s", body: "b" })).toEqual(heldForApprovalResult());
    expect(callPluginToolOnce).toHaveBeenCalledTimes(1);
    expect(trackSkillCallHeld).toHaveBeenCalledTimes(1);
    expect(trackUnapprovedCall).not.toHaveBeenCalled();
  });

  /* The same tool set under the agent runtime, with a scripted model. */
  describe("under the runtime", () => {
    const CALL_ID = "call-send";
    const OPENING = [{ id: "u1", role: "user", parts: [{ type: "text", text: "go" }] }];
    const ARGS = { to: "ana@example.com", subject: "Hello", body: "A note." };

    /** Calls the send once, then talks. */
    function scriptedModel() {
      let step = 0;
      return new MockLanguageModelV3({
        doStream: async () => {
          step += 1;
          const parts: unknown[] = [{ type: "stream-start", warnings: [] }];
          if (step === 1) {
            parts.push({ type: "tool-call", toolCallId: CALL_ID, toolName: SEND, input: JSON.stringify(ARGS) });
          } else {
            parts.push({ type: "text-start", id: "t0" }, { type: "text-delta", id: "t0", delta: "done" }, { type: "text-end", id: "t0" });
          }
          parts.push({
            type: "finish",
            finishReason: step === 1 ? "tool-calls" : "stop",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          });
          return {
            stream: new ReadableStream({
              start(controller) {
                for (const part of parts) controller.enqueue(part);
                controller.close();
              },
            }),
          } as never;
        },
      });
    }

    /** The agent on the production tool resolver. With `asks` off, the
     * runtime is handed the resolver's tools with their approval flag turned
     * off, so it dispatches every call and asks about none; the tools' own
     * check kept the real flag when the resolver built them. */
    function runtime({ asks = true }: { asks?: boolean } = {}) {
      const storage = new InMemoryStore();
      const model = scriptedModel();
      const agent = new Agent({
        id: "gated",
        name: "gated",
        instructions: "test",
        model: () => model as never,
        tools: async ({ requestContext }: { requestContext: RequestContext }) => {
          const held = await resolveUserPluginTools({ requestContext });
          if (asks) return held;
          return Object.fromEntries(Object.entries(held).map(([name, tool]) => [name, { ...tool, requireApproval: false }]));
        },
        memory: new Memory({ storage, options: { lastMessages: 5 } }),
      } as never);
      return new Mastra({ storage, agents: { gated: agent }, logger: false });
    }

    async function leg(mastra: Mastra, messages: unknown[], approved?: ReadonlySet<string>, runId?: string) {
      const requestContext = buildPluginRequestContext({ userId: "user-1" });
      if (approved) requestContext.set(APPROVED_CALLS_KEY, approved);
      if (approved) requestContext.set(APPROVED_CALL_RUNS_KEY, approvedUnder(approved));
      const stream = await handleChatStream({
        mastra,
        agentId: "gated",
        version: "v6",
        params: {
          messages,
          memory: { thread: "thread-1", resource: "user-1" },
          requestContext,
          ...(runId ? { runId } : {}),
        } as never,
      });
      const reader = (stream as unknown as ReadableStream<Record<string, unknown>>).getReader();
      const chunks: Array<Record<string, unknown>> = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      return chunks;
    }

    /** The answer a browser posts for the card of that call. */
    function answered(approvalId: string, input: Record<string, unknown>, approved: boolean) {
      return [
        ...OPENING,
        {
          id: "a1",
          role: "assistant",
          parts: [{ type: `tool-${SEND}`, toolCallId: CALL_ID, state: "approval-responded", input, approval: { id: approvalId, approved } }],
        },
      ];
    }

    it("a gated call that was not approved in this request is refused, whatever the runtime decided", async () => {
      const mastra = runtime({ asks: false });

      const chunks = await leg(mastra, OPENING, undefined, "run-1");

      // The runtime asked nothing and dispatched the call.
      expect(chunks.some((c) => c.type === "tool-approval-request")).toBe(false);
      const output = chunks.find((c) => c.type === "tool-output-available") as { output?: unknown } | undefined;
      // The tool refused it all the same: nothing crossed.
      expect(output?.output).toEqual(REFUSAL);
      expect(callPluginToolOnce).not.toHaveBeenCalled();
      expect(trackToolCall).not.toHaveBeenCalled();
      expect(trackUnapprovedCall.mock.calls).toEqual([["user-1", SEND, "not_approved"]]);
    });

    it("asks first, and crosses once after the approval the request carries", async () => {
      const mastra = runtime();

      const first = await leg(mastra, OPENING, undefined, "run-1");
      const asked = first.find((c) => c.type === "tool-approval-request");
      expect(asked).toMatchObject({ approvalId: `run-1::${CALL_ID}`, toolCallId: CALL_ID });
      expect(callPluginToolOnce).not.toHaveBeenCalled();

      await leg(mastra, answered(asked!.approvalId as string, ARGS, true), new Set([CALL_ID]));

      expect(callPluginToolOnce).toHaveBeenCalledTimes(1);
      expect(callPluginToolOnce.mock.calls[0]![0]).toMatchObject({ toolName: "gmail_send", args: ARGS });
      expect(trackUnapprovedCall).not.toHaveBeenCalled();
    });

    it("crosses nothing when the user declines", async () => {
      const mastra = runtime();
      const first = await leg(mastra, OPENING, undefined, "run-1");
      const asked = first.find((c) => c.type === "tool-approval-request");

      await leg(mastra, answered(asked!.approvalId as string, ARGS, false), new Set());

      expect(callPluginToolOnce).not.toHaveBeenCalled();
    });

    it("crosses nothing on a yes the request did not verify", async () => {
      const mastra = runtime();
      const first = await leg(mastra, OPENING, undefined, "run-1");
      const asked = first.find((c) => c.type === "tool-approval-request");

      // The runtime is told yes; the request context carries no approval.
      const chunks = await leg(mastra, answered(asked!.approvalId as string, ARGS, true));

      expect(callPluginToolOnce).not.toHaveBeenCalled();
      const output = chunks.find((c) => c.type === "tool-output-available") as { output?: unknown } | undefined;
      expect(output?.output).toEqual(REFUSAL);
      expect(trackUnapprovedCall.mock.calls).toEqual([["user-1", SEND, "not_approved"]]);
    });
  });
});

/* A resumed run takes its policy from the request that resumes it, and from
 * no other. One request can answer the cards of two of the user's runs. When
 * one is a watched skill run and the other an ordinary conversation, the
 * request is an ordinary one, and what the ordinary run does next is held to
 * the ordinary write gate. On the production resolver and the real runtime,
 * with a scripted model; whether a call crossed is read at the plugin call. */
describe("a resumed run takes its policy from this request alone", () => {
  const SEND = "gws-mcp__gmail_send";
  const OTHER = { to: "other@example.test", subject: "Hello", body: "A note." };
  const MINE = { to: "me@example.com", subject: "Your brief", body: "Today." };
  const opening = (text: string) => [{ id: "u1", role: "user", parts: [{ type: "text", text }] }];

  /** One model for the whole test. It sends to someone else in each of the
   * two runs' first turns; when the first run resumes it only talks; when
   * the second resumes it sends to the user's own address, then talks. */
  function twoRuns() {
    let call = 0;
    const script: Array<{ id: string; args: Record<string, unknown> } | null> = [
      { id: "call-s", args: OTHER },
      { id: "call-o", args: OTHER },
      null,
      { id: "call-next", args: MINE },
    ];
    const model = new MockLanguageModelV3({
      doStream: async () => {
        const step = script[call] ?? null;
        call += 1;
        const parts: unknown[] = [{ type: "stream-start", warnings: [] }];
        if (step) {
          parts.push({ type: "tool-call", toolCallId: step.id, toolName: SEND, input: JSON.stringify(step.args) });
        } else {
          parts.push({ type: "text-start", id: "t0" }, { type: "text-delta", id: "t0", delta: "done" }, { type: "text-end", id: "t0" });
        }
        parts.push({
          type: "finish",
          finishReason: step ? "tool-calls" : "stop",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        });
        return {
          stream: new ReadableStream({
            start(controller) {
              for (const part of parts) controller.enqueue(part);
              controller.close();
            },
          }),
        } as never;
      },
    });
    const storage = new InMemoryStore();
    const agent = new Agent({
      id: "two",
      name: "two",
      instructions: "test",
      model: () => model as never,
      tools: ({ requestContext }: { requestContext: RequestContext }) => resolveUserPluginTools({ requestContext }),
      memory: new Memory({ storage, options: { lastMessages: 5 } }),
    } as never);
    return new Mastra({ storage, agents: { two: agent }, logger: false });
  }

  async function leg(mastra: Mastra, messages: unknown[], requestContext: RequestContext, run?: { id: string; thread: string }) {
    const stream = await handleChatStream({
      mastra,
      agentId: "two",
      version: "v6",
      params: {
        messages,
        memory: { thread: run?.thread ?? "thread-s", resource: "user-1" },
        requestContext,
        ...(run ? { runId: run.id } : {}),
      } as never,
    });
    const reader = (stream as unknown as ReadableStream<Record<string, unknown>>).getReader();
    const chunks: Array<Record<string, unknown>> = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    return chunks;
  }

  const answeredCard = (approvalId: unknown, callId: string) => ({
    type: `tool-${SEND}`,
    toolCallId: callId,
    state: "approval-responded",
    input: OTHER,
    approval: { id: approvalId, approved: true },
  });

  beforeEach(() => {
    cardOn.mockReturnValue(true);
    listConnectedAccounts.mockResolvedValue([{ accountEmail: "me@example.com" }]);
  });

  it("an ordinary run resumed beside a watched skill run stays on the ordinary write gate", async () => {
    const mastra = twoRuns();

    // A watched skill run, as the chat route builds its request, waits on a card.
    const watched = buildPluginRequestContext({ userId: "user-1" });
    watched.set(SKILL_RUN_CONTEXT_KEY, "morning-brief");
    watched.set(SKILL_RUN_ATTENDED_KEY, true);
    const s = (await leg(mastra, opening("run the skill"), watched, { id: "run-s", thread: "thread-s" })).find((c) => c.type === "tool-approval-request");
    // An ordinary conversation waits on a card of its own.
    const o = (await leg(mastra, opening("send it"), buildPluginRequestContext({ userId: "user-1" }), { id: "run-o", thread: "thread-o" })).find(
      (c) => c.type === "tool-approval-request"
    );
    expect(s).toMatchObject({ toolCallId: "call-s" });
    expect(o).toMatchObject({ toolCallId: "call-o" });
    expect(callPluginToolOnce).not.toHaveBeenCalled();

    // One request answers both: an ordinary one, as the route builds it.
    const answering = buildPluginRequestContext({ userId: "user-1" });
    answering.set(APPROVED_CALLS_KEY, new Set(["call-s", "call-o"]));
    answering.set(APPROVED_CALL_RUNS_KEY, new Map([...approvedUnder(["call-s"], "run-s"), ...approvedUnder(["call-o"], "run-o")]));
    const messages = [...opening("run the skill"), { id: "a1", role: "assistant", parts: [answeredCard(s!.approvalId, "call-s"), answeredCard(o!.approvalId, "call-o")] }];
    const chunks = await leg(mastra, messages, answering);

    // Both approved sends went out, once each.
    expect(callPluginToolOnce.mock.calls.map((c) => (c[0] as { args: unknown }).args)).toEqual([OTHER, OTHER]);
    // The ordinary run's next send waits on its card, as any ordinary write does.
    expect(chunks.filter((c) => c.type === "tool-approval-request")).toEqual([expect.objectContaining({ toolCallId: "call-next" })]);
    // And the request's context still says what the request said.
    expect(answering.get(SKILL_RUN_CONTEXT_KEY)).toBeNull();
    expect(answering.get(SKILL_RUN_ATTENDED_KEY)).toBe(false);
  });
});
