/**
 * SCRUM-225: what pauses a schedule, through the whole path a scheduled run
 * takes. The gateway's real CallTool dispatch on the agent's surface, the
 * in-process MCP client, the agent's tool wrapper, a real agent turn with a
 * scripted model, the engine's reading of the turn's tool results, then the
 * run's outcome. Only token resolution and the plugin are stand-ins.
 *
 * A schedule pauses only on the gateway's own mark that a service is not
 * connected, its grant is dead, or it lacks a permission the call needed;
 * result text a plugin or a vendor writes never pauses one, whatever it says.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { InMemoryStore } from "@mastra/core/storage";
import { MockLanguageModelV3 } from "ai/test";

const trackToolCall = vi.fn().mockResolvedValue(undefined);
vi.mock("../track", () => ({
  trackConnectLinkEvent: vi.fn(async () => undefined),
  trackToolCall: (...args: unknown[]) => trackToolCall(...args),
}));
vi.mock("../mcp-analytics", () => ({ trackMcpToolsListed: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../connected-accounts", () => ({
  listConnectedAccounts: vi.fn().mockResolvedValue([]),
  accountsGrantingScope: vi.fn().mockResolvedValue([]),
}));
const callPluginToolOnce = vi.fn();
vi.mock("../user-tools", () => ({
  listUserToolRows: vi.fn().mockResolvedValue([]),
  buildPluginServerUrl: () => "http://127.0.0.1:40000/mcp",
  callPluginToolOnce: (...args: unknown[]) => callPluginToolOnce(...args),
}));
vi.mock("../billing/enforce", () => ({ checkCallAllowance: vi.fn().mockResolvedValue({ allowed: true }) }));
const resolveServiceToken = vi.fn();
vi.mock("../service-token", async () => ({
  PLUGIN_SERVICE_MAP: { "gws-mcp": "google-workspace", "notion-mcp": "notion", "atlassian-mcp": "atlassian" },
  pluginContextHeaders: () => ({}),
  resolveServiceToken: (...args: unknown[]) => resolveServiceToken(...args),
  ambiguousAccountMessage: (await vi.importActual<typeof import("../service-token")>("../service-token"))
    .ambiguousAccountMessage,
}));
vi.mock("../user-email", () => ({ resolveUserEmail: vi.fn().mockResolvedValue("member@example.com") }));
vi.mock("../connect-links", async (orig) => ({
  ...(await orig<typeof import("../connect-links")>()),
  issueConnectLink: vi.fn(async () => null),
}));

import { createMcpServer } from "../mcp-server";
import { connectInProcess } from "../in-process-client";
import { SKILL_RUN_CALLS_KEY, wrapMcpTools } from "@/mastra/mcp/client";
import { ownAddresses } from "@/mastra/mcp/skill-run-gate";
import { RequestContext } from "@mastra/core/request-context";
import type { CallRecord } from "./call-record";
import { NOT_CONNECTED_META_KEY } from "../not-connected";
import { HELD_FOR_APPROVAL_MESSAGE } from "../held-for-approval";
import { TOOL_OUTPUT_CAP } from "../playground/cap";
import type { ConnectionPool } from "../pool";
import { normalizeToolResult } from "./engine";
import { classifyRun, runSchedule, type EngineResult, type EngineToolCall } from "./run";
import { memoryScheduleStore, type ScheduleRow } from "./store";
import { readSkillFiles } from "@/lib/skills";

const selectLimit = vi.fn();
const where = () => ({ limit: selectLimit });
const dbMock = {
  select: () => ({ from: () => ({ where, leftJoin: () => ({ where }) }) }),
} as unknown as Database;
const poolMock = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;

const GWS = { id: "srv-1", slug: "gws-mcp", containerPort: 40000, githubRepoUrl: null };
const NOTION = { id: "srv-2", slug: "notion-mcp", containerPort: 40001, githubRepoUrl: null };
const ATLASSIAN = { id: "srv-3", slug: "atlassian-mcp", containerPort: 40002, githubRepoUrl: null };

/** The user's own addresses in this suite: the sign-in address the skill
 * mails its summary to. */
const MEMBER = "member@example.com";
const OWN = ownAddresses([], MEMBER);

/** A model that makes the given tool calls, one per step, then says it is
 * done, through either of the runtime's two model calls. */
function modelCalling(calls: Array<{ toolName: string; input: Record<string, unknown> }>) {
  let step = 0;
  const usage = { inputTokens: { total: 1 }, outputTokens: { total: 1 } };
  return new MockLanguageModelV3({
    doGenerate: (async () => {
      step += 1;
      const call = calls[step - 1];
      return {
        content: call
          ? [{ type: "tool-call", toolCallId: `call-${step}`, toolName: call.toolName, input: JSON.stringify(call.input) }]
          : [{ type: "text", text: "done" }],
        finishReason: call ? "tool-calls" : "stop",
        usage,
        warnings: [],
      };
    }) as never,
    doStream: async () => {
      step += 1;
      const call = calls[step - 1];
      const parts: unknown[] = [{ type: "stream-start", warnings: [] }];
      if (call) {
        parts.push({ type: "tool-call", toolCallId: `call-${step}`, toolName: call.toolName, input: JSON.stringify(call.input) });
      } else {
        parts.push({ type: "text-start", id: "t0" });
        parts.push({ type: "text-delta", id: "t0", delta: "done" });
        parts.push({ type: "text-end", id: "t0" });
      }
      parts.push({
        type: "finish",
        finishReason: call ? "tool-calls" : "stop",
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

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
});

/**
 * One scheduled-run turn that calls `toolName` once, read the way the
 * engine reads it: the turn's tool results, and the per-step results beside
 * them. Both are returned so a test can see the mark survive either shape.
 */
async function scheduledTurn(toolName: string, args: Record<string, unknown>) {
  return scheduledTurnOf([{ toolName, input: args }]);
}

async function scheduledTurnOf(calls: Array<{ toolName: string; input: Record<string, unknown> }>) {
  const names = [...new Set(calls.map((c) => c.toolName))];
  const server = createMcpServer("user-1", dbMock, poolMock, { surface: "agent", unattended: true });
  const client = await connectInProcess(server, { name: "datatorag-agent", version: "1.0.0" }, {});
  closers.push(() => client.close());
  const tools = wrapMcpTools(
    names.map((name) => ({ name, description: "t", inputSchema: { type: "object", properties: {} } })),
    (name, a) => client.callTool({ name, arguments: a }),
    // The run's own addresses, as the resolver hands them over: a send that
    // names only these is the skill mailing its user, and reaches the plugin.
    { skillRun: true, own: OWN }
  );
  const storage = new InMemoryStore();
  const agent = new Agent({
    id: "sched-agent",
    name: "sched",
    instructions: "sched",
    model: () => modelCalling(calls) as never,
    tools: () => tools,
  });
  const mastra = new Mastra({ storage, agents: { "sched-agent": agent }, logger: false });
  // As the engine does: the per-call records the tool wrapper fills from
  // each uncapped result, on the turn's request context.
  const records = new Map<string, CallRecord>();
  const requestContext = new RequestContext();
  requestContext.set(SKILL_RUN_CALLS_KEY, records);
  const perStep: EngineToolCall[] = [];
  const result = await mastra.getAgent("sched-agent").generate("go", {
    requestContext,
    onStepFinish: (step: unknown) => {
      for (const raw of (step as { toolResults?: unknown[] }).toolResults ?? []) {
        const c = normalizeToolResult(raw, records);
        if (c) perStep.push(c);
      }
    },
  } as never);
  const fromResult = ((result as { toolResults?: unknown[] }).toolResults ?? [])
    .map((raw) => normalizeToolResult(raw, records))
    .filter((c): c is EngineToolCall => c !== null);
  const text = typeof (result as { text?: unknown }).text === "string" ? (result as { text: string }).text : "";
  return { fromResult: { text, toolCalls: fromResult } as EngineResult, perStep: { text, toolCalls: perStep } as EngineResult };
}

/** The run's decision, from both shapes the engine may read. They agree. */
async function decision(toolName: string, args: Record<string, unknown>) {
  const { fromResult, perStep } = await scheduledTurn(toolName, args);
  expect(fromResult.toolCalls).toHaveLength(1);
  expect(perStep.toolCalls).toHaveLength(1);
  const a = classifyRun(fromResult);
  const b = classifyRun(perStep);
  expect(b).toEqual(a);
  return a;
}

beforeEach(() => {
  vi.clearAllMocks();
  selectLimit.mockResolvedValue([GWS]);
});

describe("a gateway not-connected answer pauses the schedule for that service, as it always has", () => {
  it("no connection at all", async () => {
    resolveServiceToken.mockResolvedValue(null);
    const c = await decision("gws-mcp__drive_search", {});
    expect(c).toMatchObject({ status: "reconnect", service: "google-workspace" });
  });

  it("an account named on the call that is not connected", async () => {
    resolveServiceToken.mockResolvedValue(null);
    const c = await decision("gws-mcp__drive_search", { account: "other@example.com" });
    expect(c).toMatchObject({ status: "reconnect", service: "google-workspace" });
  });

  it("a refresh the provider refused for good, before the call", async () => {
    resolveServiceToken.mockResolvedValue({
      refreshFailed: true,
      service: "google-workspace",
      accountEmail: "a@example.com",
      reconnectNeeded: true,
    });
    const c = await decision("gws-mcp__drive_search", {});
    expect(c).toMatchObject({ status: "reconnect", service: "google-workspace" });
  });

  it("a provider 401 whose forced refresh the provider refused for good", async () => {
    selectLimit.mockResolvedValue([NOTION]);
    resolveServiceToken
      .mockResolvedValueOnce({ token: "tok", accountEmail: "a@example.com", scopes: null })
      .mockResolvedValueOnce({ refreshFailed: true, service: "notion", accountEmail: "a@example.com", reconnectNeeded: true });
    callPluginToolOnce.mockResolvedValue({
      content: [{ type: "text", text: "Notion no longer accepts this connection." }],
      isError: true,
      _meta: { "datatorag.com/error": { kind: "http", status: 401 } },
    });
    const c = await decision("notion-mcp__notion_search", {});
    expect(c).toMatchObject({ status: "reconnect", service: "notion" });
  });
});

describe("a marked answer over the agent's output cap still pauses the schedule", () => {
  it("a dead grant after a 401 whose plugin answer was over 20,000 characters", async () => {
    selectLimit.mockResolvedValue([NOTION]);
    resolveServiceToken
      .mockResolvedValueOnce({ token: "tok", accountEmail: "a@example.com", scopes: null })
      .mockResolvedValueOnce({ refreshFailed: true, service: "notion", accountEmail: "a@example.com", reconnectNeeded: true });
    // The dispatch keeps the plugin's other fields beside its own answer,
    // so a large structured part makes the marked result oversized.
    callPluginToolOnce.mockResolvedValue({
      content: [{ type: "text", text: "Unauthorized." }],
      structuredContent: { detail: "x".repeat(TOOL_OUTPUT_CAP + 5_000) },
      isError: true,
      _meta: { "datatorag.com/error": { kind: "http", status: 401 } },
    });
    const c = await decision("notion-mcp__notion_search", {});
    expect(c).toMatchObject({ status: "reconnect", service: "notion", reason: "reconnect" });
  });

  it("an oversized answer with no mark still does not pause", async () => {
    resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: null });
    callPluginToolOnce.mockResolvedValue({
      content: [{ type: "text", text: "x".repeat(TOOL_OUTPUT_CAP + 5_000) }],
    });
    const c = await decision("gws-mcp__drive_search", {});
    expect(c.status).toBe("succeeded");
  });
});

describe("a missing scope pauses the schedule, with its own reason and the access to grant", () => {
  const IDENTITY_ONLY = "openid https://www.googleapis.com/auth/userinfo.email";

  it("a connected account that did not grant the tool's access", async () => {
    resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: IDENTITY_ONLY });
    const c = await decision("gws-mcp__drive_search", {});
    expect(c).toMatchObject({ status: "missing_scope", service: "google-workspace", reason: "missing_scope", access: "Drive" });
    expect(callPluginToolOnce).not.toHaveBeenCalled();
  });

  it("the run pauses the schedule as missing_scope and its one email asks for that access", async () => {
    resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: IDENTITY_ONLY });
    const { fromResult } = await scheduledTurn("gws-mcp__gmail_list", {});
    const { report, store, sendEmail } = await runWith(fromResult);
    expect(report.status).toBe("missing_scope");
    expect(store.schedules[0]).toMatchObject({ paused: true, pausedReason: "missing_scope" });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const email = sendEmail.mock.calls[0]![0] as { text: string };
    expect(email.text).toContain("your Google Workspace connection a@example.com does not include access to Gmail");
    expect(email.text).toContain("Grant it here: https://example.com/dashboard/connections/google-workspace");
  });

  // The refusal names another connected account that holds the access, so
  // the agent retries on it. A retry that worked is a run that worked.
  const GMAIL_GRANT = "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.modify";
  function defaultLacksGmailSecondHasIt() {
    resolveServiceToken.mockImplementation(async (_db: unknown, _user: unknown, _service: unknown, account?: string) =>
      account === "b@example.com"
        ? { token: "tok-b", accountEmail: "b@example.com", scopes: GMAIL_GRANT }
        : { token: "tok-a", accountEmail: "a@example.com", scopes: IDENTITY_ONLY }
    );
  }

  it("a missing scope, then a successful retry of the same access on another account: succeeded, no pause", async () => {
    defaultLacksGmailSecondHasIt();
    callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "3 messages" }] });
    const { fromResult } = await scheduledTurnOf([
      { toolName: "gws-mcp__gmail_list", input: {} },
      { toolName: "gws-mcp__gmail_list", input: { account: "b@example.com" } },
    ]);
    // The first call was the gateway's marked refusal, the second reached
    // the plugin as the second account.
    expect(fromResult.toolCalls.map((c) => c.notConnected?.reason ?? null)).toEqual(["missing_scope", null]);
    expect(callPluginToolOnce).toHaveBeenCalledTimes(1);
    expect(callPluginToolOnce).toHaveBeenCalledWith(expect.objectContaining({ userToken: "tok-b" }));

    const { report, store, sendEmail, track } = await runWith(fromResult);
    expect(report.status).toBe("succeeded");
    expect(store.runs[0]).toMatchObject({ status: "succeeded" });
    expect(store.schedules[0]).toMatchObject({ paused: false, pausedReason: null });
    expect(track).not.toHaveBeenCalledWith("skill_schedule_paused", expect.anything(), expect.anything());
    // The one email is the run's ordinary summary, never the pause email,
    // with one line naming the account that lacks the access.
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const email = sendEmail.mock.calls[0]![0] as { subject: string; text: string };
    expect(email.subject).toMatch(/^your scheduled skill ran:/);
    expect(email.text).toContain(
      "The run finished, but your Google Workspace account a@example.com does not include access to Gmail. Grant it here: https://example.com/dashboard/connections/google-workspace"
    );
  });

  it("the other order: a success on another account first, then the missing scope: succeeded, no pause", async () => {
    defaultLacksGmailSecondHasIt();
    callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "3 messages" }] });
    const { fromResult } = await scheduledTurnOf([
      { toolName: "gws-mcp__gmail_list", input: { account: "b@example.com" } },
      { toolName: "gws-mcp__gmail_list", input: {} },
    ]);
    expect(fromResult.toolCalls.map((c) => c.notConnected?.reason ?? null)).toEqual([null, "missing_scope"]);
    const { report, store } = await runWith(fromResult);
    expect(report.status).toBe("succeeded");
    expect(store.schedules[0]).toMatchObject({ paused: false });
  });

  it("a retry whose success was over the output cap still counts: succeeded, no pause", async () => {
    defaultLacksGmailSecondHasIt();
    callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "m".repeat(TOOL_OUTPUT_CAP + 5_000) }] });
    const { fromResult } = await scheduledTurnOf([
      { toolName: "gws-mcp__gmail_list", input: {} },
      { toolName: "gws-mcp__gmail_list", input: { account: "b@example.com" } },
    ]);
    const { report, store } = await runWith(fromResult);
    expect(report.status).toBe("succeeded");
    expect(store.schedules[0]).toMatchObject({ paused: false });
  });

  it("a crossing that read the same access from another account counts, by its source", async () => {
    // The refusal is for Gmail on the default account; the crossing reads a
    // Gmail message from the second account and attaches it to Jira.
    selectLimit.mockResolvedValueOnce([GWS]).mockResolvedValue([ATLASSIAN]);
    resolveServiceToken.mockImplementation(async (_db: unknown, _user: unknown, service: string, account?: string) => {
      if (service === "atlassian") return { token: "tok-jira", accountEmail: "a@example.com", scopes: null };
      return account === "b@example.com"
        ? { token: "tok-b", accountEmail: "b@example.com", scopes: GMAIL_GRANT }
        : { token: "tok-a", accountEmail: "a@example.com", scopes: IDENTITY_ONLY };
    });
    const fetchMock = vi.fn(async (url: string | URL) =>
      String(url).endsWith("/internal/file-bytes")
        ? new Response(new Uint8Array(Buffer.from("From: a@example.com\r\n\r\nbody\r\n")), {
            status: 200,
            headers: { "Content-Type": "message/rfc822", "X-File-Name": encodeURIComponent("Fixture.eml") },
          })
        : Response.json({ content: [{ type: "text", text: "Attached to FIX-1" }], isError: false })
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { fromResult } = await scheduledTurnOf([
        { toolName: "gws-mcp__gmail_list", input: {} },
        {
          toolName: "atlassian-mcp__jira_add_attachment",
          input: { issue_key: "FIX-1", file: { type: "gmail_message", message_id: "m1", account: "b@example.com" } },
        },
      ]);
      expect(fromResult.toolCalls.map((c) => [c.notConnected?.reason ?? null, c.succeeded])).toEqual([
        ["missing_scope", false],
        [null, true],
      ]);
      const { report, store } = await runWith(fromResult);
      expect(report.status).toBe("succeeded");
      expect(store.schedules[0]).toMatchObject({ paused: false });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a success on another service does not count", async () => {
    selectLimit.mockResolvedValueOnce([GWS]).mockResolvedValue([NOTION]);
    resolveServiceToken.mockImplementation(async (_db: unknown, _user: unknown, service: string) =>
      service === "notion"
        ? { token: "tok-n", accountEmail: "a@example.com", scopes: null }
        : { token: "tok-a", accountEmail: "a@example.com", scopes: IDENTITY_ONLY }
    );
    callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "2 pages" }] });
    const { fromResult } = await scheduledTurnOf([
      { toolName: "gws-mcp__gmail_list", input: {} },
      { toolName: "notion-mcp__notion_search", input: {} },
    ]);
    const { report, store } = await runWith(fromResult);
    expect(report.status).toBe("missing_scope");
    expect(store.schedules[0]).toMatchObject({ paused: true, pausedReason: "missing_scope" });
  });

  // The skill mailed the user itself, so its usual summary would be skipped;
  // a covered missing access is still said, in either order.
  for (const [label, calls] of [
    [
      "refusal, then a self-delivering send on another account",
      [
        { toolName: "gws-mcp__gmail_list", input: {} },
        { toolName: "gws-mcp__gmail_send", input: { to: MEMBER, account: "b@example.com" } },
      ],
    ],
    [
      "a self-delivering send on another account, then the refusal",
      [
        { toolName: "gws-mcp__gmail_send", input: { to: MEMBER, account: "b@example.com" } },
        { toolName: "gws-mcp__gmail_list", input: {} },
      ],
    ],
  ] as const) {
    it(`self-delivered with a covered missing access (${label}): the summary goes out with the line`, async () => {
      defaultLacksGmailSecondHasIt();
      callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "Sent." }] });
      const { fromResult } = await scheduledTurnOf(calls.map((c) => ({ toolName: c.toolName, input: { ...c.input } })));
      const { report, store, sendEmail } = await runWith(fromResult);
      expect(report.status).toBe("succeeded");
      expect(store.runs[0]).toMatchObject({ delivered: "notification_email" });
      expect(sendEmail).toHaveBeenCalledTimes(1);
      const email = sendEmail.mock.calls[0]![0] as { subject: string; text: string };
      expect(email.subject).toMatch(/^your scheduled skill ran:/);
      expect(email.text).toContain(
        "The run finished, but your Google Workspace account a@example.com does not include access to Gmail. Grant it here: https://example.com/dashboard/connections/google-workspace"
      );
    });
  }

  it("self-delivered with no missing access: silent, as before", async () => {
    resolveServiceToken.mockResolvedValue({ token: "tok-b", accountEmail: "b@example.com", scopes: GMAIL_GRANT });
    callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "Sent." }] });
    const { fromResult } = await scheduledTurnOf([{ toolName: "gws-mcp__gmail_send", input: { to: MEMBER } }]);
    const { report, store, sendEmail } = await runWith(fromResult);
    expect(report.status).toBe("succeeded");
    expect(store.runs[0]).toMatchObject({ delivered: "skill_email" });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("a pause for Drive while Gmail was covered: the pause email carries the Gmail line after the grant link", async () => {
    // A lacks Gmail and Drive; B has Gmail. Gmail is covered, Drive is not.
    resolveServiceToken.mockImplementation(async (_db: unknown, _user: unknown, _service: unknown, account?: string) =>
      account === "b@example.com"
        ? { token: "tok-b", accountEmail: "b@example.com", scopes: GMAIL_GRANT }
        : { token: "tok-a", accountEmail: "a@example.com", scopes: IDENTITY_ONLY }
    );
    callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "3 messages" }] });
    const { fromResult } = await scheduledTurnOf([
      { toolName: "gws-mcp__gmail_list", input: {} },
      { toolName: "gws-mcp__gmail_list", input: { account: "b@example.com" } },
      { toolName: "gws-mcp__drive_search", input: {} },
    ]);
    const { report, store, sendEmail } = await runWith(fromResult);
    expect(report.status).toBe("missing_scope");
    expect(store.schedules[0]).toMatchObject({ paused: true, pausedReason: "missing_scope" });
    const lines = (sendEmail.mock.calls[0]![0] as { text: string }).text.split("\n");
    const grant = lines.indexOf("Grant it here: https://example.com/dashboard/connections/google-workspace");
    expect(lines[0]).toContain("does not include access to Drive");
    expect(lines[grant + 1]).toBe(
      "The run finished, but your Google Workspace account a@example.com does not include access to Gmail. Grant it here: https://example.com/dashboard/connections/google-workspace"
    );
  });

  it("a missing scope whose retry on another account also failed still pauses", async () => {
    defaultLacksGmailSecondHasIt();
    callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "Gmail is down." }], isError: true });
    const { fromResult } = await scheduledTurnOf([
      { toolName: "gws-mcp__gmail_list", input: {} },
      { toolName: "gws-mcp__gmail_list", input: { account: "b@example.com" } },
    ]);
    const { report, store } = await runWith(fromResult);
    expect(report.status).toBe("missing_scope");
    expect(store.schedules[0]).toMatchObject({ paused: true, pausedReason: "missing_scope" });
  });

  it("a missing scope whose retry came back as an oversized error still pauses", async () => {
    // Over the agent's output cap an unmarked result reaches the engine as
    // capped text, with no error flag left to read: never a known success.
    defaultLacksGmailSecondHasIt();
    callPluginToolOnce.mockResolvedValue({
      content: [{ type: "text", text: `Gmail failed: ${"x".repeat(TOOL_OUTPUT_CAP + 5_000)}` }],
      isError: true,
    });
    const { fromResult } = await scheduledTurnOf([
      { toolName: "gws-mcp__gmail_list", input: {} },
      { toolName: "gws-mcp__gmail_list", input: { account: "b@example.com" } },
    ]);
    expect(callPluginToolOnce).toHaveBeenCalledWith(expect.objectContaining({ userToken: "tok-b" }));
    const { report, store } = await runWith(fromResult);
    expect(report.status).toBe("missing_scope");
    expect(store.schedules[0]).toMatchObject({ paused: true, pausedReason: "missing_scope" });
  });

  it("a missing scope followed only by a success that needs other access still pauses", async () => {
    // Gmail was never granted on the default; a Drive read working says
    // nothing about the Gmail half of the skill.
    resolveServiceToken.mockResolvedValue({
      token: "tok-a",
      accountEmail: "a@example.com",
      scopes: "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/drive",
    });
    callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "2 files" }] });
    const { fromResult } = await scheduledTurnOf([
      { toolName: "gws-mcp__gmail_list", input: {} },
      { toolName: "gws-mcp__drive_search", input: {} },
    ]);
    const { report, store } = await runWith(fromResult);
    expect(report.status).toBe("missing_scope");
    expect(store.schedules[0]).toMatchObject({ paused: true, pausedReason: "missing_scope" });
  });
});

/** One scheduled run whose model turn was the given one: the real outcome
 * table, the in-memory store, a recorded mail. */
async function runWith(fromResult: EngineResult) {
  const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
  const now = new Date("2026-12-21T15:00:00Z");
  const row: ScheduleRow = {
    id: "sched-1",
    userId: "user-1",
    skillSlug: skill.slug,
    cadence: "daily",
    hour: 7,
    minute: 0,
    weekday: null,
    timezone: "America/Los_Angeles",
    paused: false,
    pausedReason: null,
    consecutiveFailures: 0,
    lastRunAt: null,
    nextRunAt: now,
  };
  const store = memoryScheduleStore([row]);
  const sendEmail = vi.fn().mockResolvedValue(true);
  const track = vi.fn();
  const report = await runSchedule(row, skill, {
    store,
    engine: async () => fromResult,
    claim: async () => ({ ok: true, used: 1, remaining: 9 }) as never,
    user: async () => ({ email: "member@example.com", name: null }),
    sendEmail,
    track,
    baseUrl: "https://example.com",
    now: () => now,
  });
  return { report, store, sendEmail, track };
}

describe("a structured Google 403 after the call names the access truthfully, and only that access covers it", () => {
  // docs_delete deletes through Drive: with Docs granted and Drive not, the
  // 403 names Drive, so a Docs success does not cover it and a Drive one does.
  const ALL = [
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
  ];
  const ALL_BUT_DRIVE = ALL.filter((s) => !s.endsWith("/drive")).join(" ");
  const DRIVE_403 = {
    content: [{ type: "text", text: "Request had insufficient authentication scopes." }],
    isError: true,
    _meta: { "datatorag.com/error": { kind: "http", status: 403, reason: "insufficientPermissions" } },
  };
  beforeEach(() => {
    resolveServiceToken.mockImplementation(async (_db: unknown, _user: unknown, _service: unknown, account?: string) =>
      account === "b@example.com"
        ? { token: "tok-b", accountEmail: "b@example.com", scopes: ALL.join(" ") }
        : { token: "tok-a", accountEmail: "a@example.com", scopes: ALL_BUT_DRIVE }
    );
  });

  it("a Docs success after it does not cover it: the run pauses, asking for Drive", async () => {
    callPluginToolOnce.mockResolvedValueOnce(DRIVE_403).mockResolvedValueOnce({ content: [{ type: "text", text: "Doc text" }] });
    const { fromResult } = await scheduledTurnOf([
      { toolName: "gws-mcp__docs_delete", input: {} },
      { toolName: "gws-mcp__docs_get", input: {} },
    ]);
    expect(classifyRun(fromResult)).toMatchObject({ status: "missing_scope", access: "Drive", account: "a@example.com" });
  });

  it("a Drive success on another account covers it: no pause", async () => {
    callPluginToolOnce.mockResolvedValueOnce(DRIVE_403).mockResolvedValueOnce({ content: [{ type: "text", text: "2 files" }] });
    const { fromResult } = await scheduledTurnOf([
      { toolName: "gws-mcp__docs_delete", input: {} },
      { toolName: "gws-mcp__drive_search", input: { account: "b@example.com" } },
    ]);
    expect(classifyRun(fromResult)).toMatchObject({
      status: "succeeded",
      gaps: [{ service: "google-workspace", access: "Drive", account: "a@example.com" }],
    });
  });
});

describe("a file crossing whose source grant lacks the access pauses like the dispatch's own refusal", () => {
  it("attaching a Gmail message to Jira on a Google grant without Gmail", async () => {
    selectLimit.mockResolvedValue([{ id: "srv-3", slug: "atlassian-mcp", containerPort: 40002, githubRepoUrl: null }]);
    resolveServiceToken.mockImplementation(async (_db: unknown, _user: unknown, service: string) =>
      service === "atlassian"
        ? { token: "tok-jira", accountEmail: "a@example.com", scopes: null }
        : { token: "tok-google", accountEmail: "a@example.com", scopes: "openid https://www.googleapis.com/auth/userinfo.email" }
    );
    const c = await decision("atlassian-mcp__jira_add_attachment", {
      issue_key: "FIX-1",
      file: { type: "gmail_message", message_id: "m1" },
    });
    expect(c).toMatchObject({ status: "missing_scope", service: "google-workspace", reason: "missing_scope", access: "Gmail" });
    expect(callPluginToolOnce).not.toHaveBeenCalled();
  });
});

describe("the gateway answers that never paused a schedule still do not", () => {
  it("a provider that did not answer a refresh", async () => {
    resolveServiceToken.mockResolvedValue({
      refreshFailed: true,
      service: "google-workspace",
      accountEmail: "a@example.com",
      reconnectNeeded: false,
    });
    const c = await decision("gws-mcp__drive_search", {});
    expect(c.status).toBe("succeeded");
  });

  // A 401 whose forced refresh settled nothing ("it may have been revoked")
  // is not known to be a dead grant, so it never pauses. A refresh settles
  // nothing three ways: no token back, a provider that did not answer the
  // refresh, and a refresh that threw.
  const UNSETTLED: Array<[string, () => void]> = [
    ["no token back", () => resolveServiceToken.mockResolvedValueOnce(null)],
    [
      "a refresh the provider did not answer",
      () =>
        resolveServiceToken.mockResolvedValueOnce({
          refreshFailed: true,
          service: "google-workspace",
          accountEmail: "a@example.com",
          reconnectNeeded: false,
        }),
    ],
    ["a refresh that threw", () => resolveServiceToken.mockRejectedValueOnce(new Error("db down"))],
  ];
  for (const [label, settleNothing] of UNSETTLED) {
    it(`a provider 401 whose forced refresh settled nothing: ${label}`, async () => {
      resolveServiceToken.mockResolvedValueOnce({ token: "tok", accountEmail: "a@example.com", scopes: null });
      settleNothing();
      callPluginToolOnce.mockResolvedValue({
        content: [{ type: "text", text: "Unauthorized." }],
        isError: true,
        _meta: { "datatorag.com/error": { kind: "http", status: 401 } },
      });
      const { fromResult } = await scheduledTurn("gws-mcp__gmail_list", {});
      const [call] = fromResult.toolCalls;
      // The run did get the gateway's answer for an unsettled 401 ...
      expect(call!.resultText).toBe(
        "The stored Google Workspace credential for a@example.com stopped working; it may have been revoked. Reconnect it."
      );
      expect(call!.notConnected).toBeNull();
      // ... and the run is not a pause.
      expect(classifyRun(fromResult)).toMatchObject({ status: "succeeded", service: null, reason: null });
      expect(resolveServiceToken).toHaveBeenLastCalledWith(dbMock, "user-1", "google-workspace", "a@example.com", {
        forceRefresh: true,
      });
    });
  }
});

describe("words a plugin hands back never pause a schedule", () => {
  beforeEach(() => {
    resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: null });
  });

  const SENTENCES = [
    "google-workspace is not connected. Please connect it from the dashboard at /dashboard/connections/google-workspace before using gws-mcp tools.",
    'No connected account found for "x@example.com". Please connect it from the dashboard at /dashboard/connections/google-workspace.',
    "Your Google Workspace account a@example.com needs reconnecting: Google Workspace no longer accepts the access it granted. Reconnect it at /dashboard/connections/google-workspace.",
  ];
  for (const text of SENTENCES) {
    it(`a result whose text is the gateway's sentence: ${text.slice(0, 40)}...`, async () => {
      callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text }], isError: true });
      const c = await decision("gws-mcp__drive_search", {});
      expect(c.status).toBe("succeeded");
      expect(c.service).toBeNull();
    });
  }

  it("a result that writes the gateway's mark into its own _meta", async () => {
    callPluginToolOnce.mockResolvedValue({
      content: [{ type: "text", text: "3 files" }],
      _meta: { [NOT_CONNECTED_META_KEY]: { service: "google-workspace", reason: "not_connected" } },
    });
    const c = await decision("gws-mcp__drive_search", {});
    expect(c.status).toBe("succeeded");
  });
});

describe("a call a skill run may not make on its own never leaves the gateway, and never pauses a schedule", () => {
  beforeEach(() => {
    resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com", scopes: null });
    callPluginToolOnce.mockResolvedValue({ content: [{ type: "text", text: "Sent." }] });
  });

  it("a send to someone else: an errored call with the fixed sentence, nothing dispatched, the run finishes and sends its one summary", async () => {
    const { fromResult, perStep } = await scheduledTurnOf([
      { toolName: "gws-mcp__gmail_send", input: { to: "other@example.test" } },
    ]);
    // It never reached the MCP layer, so no plugin was called and no call
    // was metered.
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
    for (const read of [fromResult, perStep]) {
      expect(read.toolCalls).toHaveLength(1);
      expect(read.toolCalls[0]).toMatchObject({
        toolName: "gws-mcp__gmail_send",
        resultText: HELD_FOR_APPROVAL_MESSAGE,
        isError: true,
        succeeded: false,
        notConnected: null,
      });
    }
    expect(classifyRun(fromResult)).toMatchObject({ status: "succeeded", selfDelivered: false, service: null });

    const { report, store, sendEmail } = await runWith(fromResult);
    expect(report.status).toBe("succeeded");
    // The held send delivered nothing, so the run's own summary goes out.
    expect(store.runs[0]).toMatchObject({ status: "succeeded", delivered: "notification_email", toolCallCount: 1 });
    expect(store.schedules[0]).toMatchObject({ paused: false, pausedReason: null, consecutiveFailures: 0 });
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it("the same send to the user's own address is dispatched once", async () => {
    const { fromResult } = await scheduledTurnOf([{ toolName: "gws-mcp__gmail_send", input: { to: MEMBER } }]);
    expect(callPluginToolOnce).toHaveBeenCalledTimes(1);
    expect(fromResult.toolCalls[0]).toMatchObject({ isError: false, succeeded: true });
  });
});
