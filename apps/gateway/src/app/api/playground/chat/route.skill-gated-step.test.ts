import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { InMemoryStore } from "@mastra/core/storage";
import type { RequestContext } from "@mastra/core/request-context";
import { Memory } from "@mastra/memory";
import { MockLanguageModelV3 } from "ai/test";
import { Chat } from "@ai-sdk/react";
import { DefaultChatTransport, lastAssistantMessageIsCompleteWithApprovalResponses } from "ai";

/**
 * A watched skill run whose one step holds several calls.
 *
 * A skill run a person started and is watching asks them, card by card,
 * before each call that reaches someone other than them, when the approval
 * card switch is on. Work on the person's own things runs with no card.
 * With the switch off such a call is refused, as it is in a run nobody is
 * watching.
 *
 * The whole path, with nothing of ours stubbed between the page and the
 * plugin: the chat route, the agent runtime, the production tool resolver,
 * and on the page's side the SDK's own chat object with the page's
 * automatic-send rule (`approval-answers.ts`). The model is scripted, so no
 * provider is called. Whether a call ran is read where it would leave the
 * gateway: at the plugin call.
 */

const USER = "user-skill-step";
const ME = "me@example.com";
const SLUG = "send-and-file";

/* -------------------------------------------------------------------------- */
/* What the route needs                                                        */
/* -------------------------------------------------------------------------- */

const getSessionUserId = vi.fn();
vi.mock("@/lib/session", () => ({ getSessionUserId: () => getSessionUserId() }));
vi.mock("@datatorag-mcp/config", () => ({
  getEnv: () => ({ ANTHROPIC_API_KEY: "test-key", PLAYGROUND_MODEL: "claude-haiku-4-5", PLAYGROUND_MESSAGE_CAP: 100 }),
}));
// One row answers both readers of this chain: the route's plan lookup and
// the tool call's lookup of the plugin's server.
vi.mock("@/lib/db", () => {
  const row = { plan: "free", id: "srv-1", slug: "gws-mcp", containerPort: 40000, githubRepoUrl: null };
  const chain = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }) };
  return { db: chain, getDb: () => chain };
});
vi.mock("@/gateway/usage/period", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/usage/period")>()),
  capExempt: async () => false,
  claimAgentRun: async () => ({ ok: true, used: 1, remaining: 24 }),
  refundAgentRun: async () => {},
}));
vi.mock("@/gateway/usage/run-usage", () => ({ recordRunUsage: async () => {} }));
const trackSkillCallHeld = vi.fn();
const trackUnapprovedCall = vi.fn();
vi.mock("@/gateway/track", () => ({
  trackPlaygroundMessage: async () => {},
  trackPlaygroundToolCall: async () => {},
  trackPlaygroundCapHit: async () => {},
  trackPlaygroundConfirm: async () => {},
  trackPlaygroundRunEnded: async () => {},
  trackPlaygroundRunCeilingHit: async () => {},
  trackAgentRun: vi.fn(),
  trackToolCall: vi.fn().mockResolvedValue(undefined),
  trackConnectCardShown: vi.fn(),
  trackSkillCallHeld: (...args: unknown[]) => trackSkillCallHeld(...args),
  trackUnapprovedCall: (...args: unknown[]) => trackUnapprovedCall(...args),
}));
vi.mock("@/gateway/playground/threads", () => ({
  userOwnsThread: async () => true,
  setThreadTitleIfEmpty: async () => {},
}));
const getMastra = vi.fn();
vi.mock("@/mastra", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/mastra")>()),
  getMastra: () => getMastra(),
}));
/** What the route handed the runtime, request by request. */
const handed: Array<{ maxSteps?: number; providerOptions?: unknown; requestContext: RequestContext }> = [];
vi.mock("@mastra/ai-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mastra/ai-sdk")>();
  return {
    ...actual,
    handleChatStream: (args: Parameters<typeof actual.handleChatStream>[0]) => {
      handed.push(args.params as never);
      return actual.handleChatStream(args);
    },
  };
});

/* -------------------------------------------------------------------------- */
/* What the production tool resolver needs                                     */
/* -------------------------------------------------------------------------- */

vi.mock("@/gateway/admin", () => ({ isAdmin: vi.fn().mockResolvedValue(false) }));
vi.mock("@/gateway/mcp-analytics", () => ({ trackMcpToolsListed: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/gateway/user-tools", () => {
  const tool = (name: string, description: string) => ({
    namespacedName: `gws-mcp__${name}`,
    name,
    description,
    schema: { type: "object", properties: {} },
    requiredService: "google-workspace",
  });
  return {
    // The registry the gateway lists for this user: more than the skill names.
    listUserToolRows: async () => [tool("gmail_search", "read"), tool("gmail_send", "send"), tool("docs_create", "write"), tool("gmail_forward", "send")],
    buildPluginServerUrl: () => "http://127.0.0.1:40000/mcp",
    callPluginToolOnce: vi.fn(),
  };
});
vi.mock("@/gateway/billing/enforce", () => ({ checkCallAllowance: vi.fn().mockResolvedValue({ allowed: true }) }));
vi.mock("@/gateway/service-token", () => ({
  PLUGIN_SERVICE_MAP: { "gws-mcp": "google-workspace" },
  pluginContextHeaders: () => ({}),
  resolveServiceToken: vi.fn().mockResolvedValue({ token: "tok", accountEmail: "me@example.com", scopes: null }),
}));
vi.mock("@/gateway/connected-accounts", () => ({
  listConnectedAccounts: async () => [],
  accountsGrantingScope: vi.fn().mockResolvedValue([]),
  disconnectService: vi.fn(),
}));
// The sign-in address a skill run counts among the person's own.
vi.mock("@/gateway/user-email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/user-email")>()),
  resolveUserEmail: async () => "me@example.com",
}));
vi.mock("@/gateway/service-launch", () => ({
  launchedServiceIds: async () => new Set(["google-workspace"]),
  offeredServiceIdsFor: async () => new Set(["google-workspace"]),
}));
// The real rule for which calls need a person, watched, and the switch.
vi.mock("@/mastra/mcp/skill-run-gate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/mastra/mcp/skill-run-gate")>();
  return { ...actual, skillRunNeedsPerson: vi.fn(actual.skillRunNeedsPerson), skillRunApprovalCardOn: vi.fn(() => false) };
});
// One skill of the person's own, beside the real catalogue: it names a send,
// a write to the person's own documents, and a read.
vi.mock("@/lib/skills", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/skills")>();
  const skill = { ...real.readSkillFiles()[0], slug: "send-and-file", title: "Send and file", tools: ["gmail_send", "docs_create", "gmail_search"] };
  return { ...real, getSkillBySlug: async (slug: string, viewer: string | null) => (slug === "send-and-file" ? skill : real.getSkillBySlug(slug, viewer)) };
});

import { resolveUserPluginTools, SKILL_RUN_ATTENDED_KEY, SKILL_RUN_CONTEXT_KEY } from "@/mastra/mcp/client";
import { skillRunApprovalCardOn, skillRunNeedsPerson } from "@/mastra/mcp/skill-run-gate";
import { callPluginToolOnce } from "@/gateway/user-tools";
import { HELD_FOR_APPROVAL_MESSAGE } from "@/gateway/held-for-approval";
import { getSkillBySlug, skillRunMessage } from "@/lib/skills";
import { SKILL_RUN_EFFORT } from "@/gateway/billing/plans";
import { SKILL_RUN_MAX_STEPS } from "@/mastra/run-steps";
import { resetRunRegistry } from "@/gateway/playground/run-registry";
import { approvalAnswerSender } from "@/app/dashboard/approval-answers";
import { POST } from "./route";

const cardOn = vi.mocked(skillRunApprovalCardOn);
const needsPerson = vi.mocked(skillRunNeedsPerson);
/** The rule itself, which every test starts from. */
const theRule = needsPerson.getMockImplementation()!;
const pluginCall = vi.mocked(callPluginToolOnce);

const SEND = "gws-mcp__gmail_send";
const FILE = "gws-mcp__docs_create";

type Call = { id: string; tool: string; args: Record<string, unknown> };
type Chunk = Record<string, unknown>;
type Part = { type: string; state?: string; toolCallId?: string; text?: string; output?: unknown; approval?: { id: string; approved?: boolean } };
type Rule = "the page's" | "the SDK's";

beforeEach(() => {
  handed.length = 0;
  pluginCall.mockReset();
  pluginCall.mockResolvedValue({ content: [{ type: "text", text: "plugin ok" }] } as never);
  needsPerson.mockReset();
  needsPerson.mockImplementation(theRule);
  cardOn.mockReset();
  cardOn.mockReturnValue(true);
  trackSkillCallHeld.mockClear();
  trackUnapprovedCall.mockClear();
  getSessionUserId.mockResolvedValue(USER);
});
afterEach(() => {
  resetRunRegistry();
});

/**
 * The route, the runtime, the production resolver, and a page.
 *
 * `script` is what the model answers, in order: a list of calls is one step
 * holding them all; anything past the end is words.
 */
function setup(script: Call[][], rule: Rule = "the page's") {
  /** The tools each request's run was resolved with, by name. */
  const toolLists: string[][] = [];
  let answers = 0;
  const model = new MockLanguageModelV3({
    doStream: async () => {
      const calls = script[answers] ?? null;
      answers += 1;
      const parts: unknown[] = [{ type: "stream-start", warnings: [] }];
      if (calls) {
        for (const call of calls) parts.push({ type: "tool-call", toolCallId: call.id, toolName: call.tool, input: JSON.stringify(call.args) });
      } else {
        parts.push({ type: "text-start", id: "t0" }, { type: "text-delta", id: "t0", delta: `words ${answers}` }, { type: "text-end", id: "t0" });
      }
      parts.push({ type: "finish", finishReason: calls ? "tool-calls" : "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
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
    id: "datatorag-playground",
    name: "playground",
    instructions: "test",
    model: () => model as never,
    // The production resolver, as the agent is built with it.
    tools: async ({ requestContext }: { requestContext: RequestContext }) => {
      const tools = await resolveUserPluginTools({ requestContext });
      toolLists.push(Object.keys(tools).sort());
      return tools;
    },
    memory: new Memory({ storage, options: { lastMessages: 20 } }),
  } as never);
  getMastra.mockReturnValue(new Mastra({ storage, agents: { "datatorag-playground": agent }, logger: false }));

  const posts: Array<{ status: number; chunks: Chunk[] }> = [];
  let inFlight = 0;
  const transport = new DefaultChatTransport({
    api: "http://localhost/api/playground/chat",
    fetch: (async (url: string, init: { body: string }) => {
      inFlight += 1;
      try {
        const res = await POST(new NextRequest(url, { method: "POST", headers: { "content-type": "application/json" }, body: init.body }));
        const text = await res.text();
        posts.push({
          status: res.status,
          chunks: text
            .split("\n")
            .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
            .map((line) => JSON.parse(line.slice(6)) as Chunk),
        });
        return new Response(text, { status: res.status, headers: res.headers });
      } finally {
        inFlight -= 1;
      }
    }) as never,
  });
  const sender = approvalAnswerSender();
  const chat = new Chat({
    transport,
    sendAutomaticallyWhen: rule === "the page's" ? sender.shouldSend : lastAssistantMessageIsCompleteWithApprovalResponses,
  });

  /** Waits until the page is at rest: no request out, and none about to be. */
  const settle = async () => {
    let quiet = 0;
    const deadline = Date.now() + 20_000;
    while (quiet < 4 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      quiet = inFlight === 0 && chat.status !== "submitted" && chat.status !== "streaming" ? quiet + 1 : 0;
    }
  };

  const lastParts = (): Part[] => (chat.messages[chat.messages.length - 1]?.parts ?? []) as Part[];
  const toolParts = () => lastParts().filter((part) => part.type.startsWith("tool-"));
  const page = {
    chat,
    /** The person starts the skill, as the page's Run does: the run message,
     * with the skill named beside it. */
    async runSkill() {
      const skill = (await getSkillBySlug(SLUG, USER))!;
      await chat.sendMessage({ text: skillRunMessage(skill) }, { body: { skill: SLUG, skillTrigger: "manual" } });
      await settle();
    },
    /** The calls whose card is waiting for an answer. */
    cards: () => toolParts().filter((part) => part.state === "approval-requested").map((part) => part.toolCallId),
    /** Each call in the last message and the state the page holds it in. */
    calls: () => Object.fromEntries(toolParts().map((part) => [part.toolCallId, part.state])),
    /** What a call came back with, as text. */
    output: (toolCallId: string) => JSON.stringify(toolParts().find((part) => part.toolCallId === toolCallId)?.output ?? null),
    text: () => lastParts().filter((part) => part.type === "text").map((part) => part.text).join(""),
    /** The person presses Approve or Deny on one call's card. */
    async answer(toolCallId: string, approved: boolean) {
      const card = toolParts().find((part) => part.toolCallId === toolCallId && part.state === "approval-requested");
      if (!card?.approval) throw new Error(`no card is waiting for ${toolCallId}`);
      sender.given(card.approval.id);
      await chat.addToolApprovalResponse({ id: card.approval.id, approved });
      await settle();
    },
  };
  /** The calls that reached the plugin, in order: the tool and its arguments. */
  const ran = () => pluginCall.mock.calls.map((call) => [(call[0] as { toolName: string }).toolName, (call[0] as { args: unknown }).args]);
  return { page, posts, toolLists, ran };
}

const TO_ANA = { to: "ana@example.test", subject: "Hello Ana", body: "A note." };
const TO_BEN = { to: "ben@example.test", subject: "Hello Ben", body: "Another." };
const TO_ME = { to: ME, subject: "Your brief", body: "Today." };
const DOC = { title: "Notes" };
const send = (id: string, args: Record<string, unknown>): Call => ({ id, tool: SEND, args });
/** Two sends to other people, with a write to the person's own documents between them. */
const STEP = [send("call-1", TO_ANA), { id: "call-2", tool: FILE, args: DOC }, send("call-3", TO_BEN)];

const SKILL_EFFORT = { anthropic: { thinking: { type: "adaptive" }, effort: SKILL_RUN_EFFORT } };
/** The skill's own list: what it names of the registry, and the built-ins a
 * skill run is given. Never the send the skill does not name. */
function expectSkillTools(names: string[]) {
  expect(names).toEqual(expect.arrayContaining([SEND, FILE, "gws-mcp__gmail_search"]));
  expect(names).not.toContain("gws-mcp__gmail_forward");
}
/** Every request so far was handed to the runtime as a leg of the skill run. */
function expectSkillLegs(count: number, toolLists: string[][]) {
  expect(handed).toHaveLength(count);
  for (const leg of handed) {
    expect(leg.requestContext.get(SKILL_RUN_CONTEXT_KEY)).toBe(SLUG);
    expect(leg.requestContext.get(SKILL_RUN_ATTENDED_KEY)).toBe(true);
    expect(leg.maxSteps).toBe(SKILL_RUN_MAX_STEPS);
    expect(leg.providerOptions).toEqual(SKILL_EFFORT);
  }
  expect(toolLists.length).toBeGreaterThanOrEqual(count);
  for (const names of toolLists) {
    expectSkillTools(names);
    expect(names).toEqual(toolLists[0]);
  }
}

describe("a watched skill run with the approval card on: one step, several calls", () => {
  it("two sends to other people and a write of the person's own, both sends approved: a card for each send, none for the write, each call once", async () => {
    const { page, posts, toolLists, ran } = setup([STEP]);

    await page.runSkill();
    // The first send waits for its card. Nothing has left the gateway.
    expect(page.cards()).toEqual(["call-1"]);
    expect(ran()).toEqual([]);

    await page.answer("call-1", true);
    // The first send ran, the write ran with no card, and the second send
    // now waits for its own.
    expect(ran()).toEqual([
      ["gmail_send", TO_ANA],
      ["docs_create", DOC],
    ]);
    expect(page.cards()).toEqual(["call-3"]);

    await page.answer("call-3", true);
    expect(ran()).toEqual([
      ["gmail_send", TO_ANA],
      ["docs_create", DOC],
      ["gmail_send", TO_BEN],
    ]);
    expect(page.cards()).toEqual([]);
    expect(page.calls()).toEqual({ "call-1": "output-available", "call-2": "output-available", "call-3": "output-available" });
    // The answer goes on.
    expect(page.text()).toBe("words 2");

    // The run message and each answer: three requests, each a leg of the
    // skill run, with the skill's tools, step limit, and effort.
    expect(posts.map((post) => post.status)).toEqual([200, 200, 200]);
    expectSkillLegs(3, toolLists);
    // Nothing was refused and nothing was held back.
    expect(trackUnapprovedCall).not.toHaveBeenCalled();
    expect(trackSkillCallHeld).not.toHaveBeenCalled();
  });

  it("one send approved and one declined: the approved one runs once, the declined one never", async () => {
    const { page, toolLists, ran } = setup([STEP]);
    await page.runSkill();
    await page.answer("call-1", true);
    expect(page.cards()).toEqual(["call-3"]);
    await page.answer("call-3", false);

    expect(ran()).toEqual([
      ["gmail_send", TO_ANA],
      ["docs_create", DOC],
    ]);
    expect(page.calls()).toEqual({ "call-1": "output-available", "call-2": "output-available", "call-3": "output-denied" });
    expect(page.text()).toBe("words 2");
    expectSkillLegs(3, toolLists);
  });

  it("a declined send is not dispatched even when the rule, asked again, would let it through", async () => {
    const { page, ran } = setup([STEP]);
    await page.runSkill();
    await page.answer("call-1", true);
    expect(page.cards()).toEqual(["call-3"]);

    // From here on the rule says the second send needs nobody, as it would
    // if the address had become one of the person's own. The person's no
    // was given to the send they were shown, and it holds.
    needsPerson.mockImplementation((name, input, own) => ((input as { to?: unknown } | null)?.to === TO_BEN.to ? false : theRule(name, input, own)));
    await page.answer("call-3", false);

    expect(ran()).toEqual([
      ["gmail_send", TO_ANA],
      ["docs_create", DOC],
    ]);
    // The tools refused it, and said so: the refusal is on record, not only
    // the absence of the call.
    expect(trackUnapprovedCall).toHaveBeenCalledTimes(1);
    expect(trackUnapprovedCall).toHaveBeenCalledWith(USER, SEND);
    expect(page.text()).toBe("words 2");
  });

  /* The control for the page's rule. Under the SDK's stock rule the first
   * answer waits for every other call in the step, and the runtime does not
   * ask about the next call until the first answer reaches it. */
  it("under the SDK's stock rule the first answer is never posted, and nothing is sent", async () => {
    const { page, posts, ran } = setup([STEP], "the SDK's");
    await page.runSkill();
    await page.answer("call-1", true);

    expect(posts).toHaveLength(1);
    expect(ran()).toEqual([]);
    expect(page.calls()).toEqual({ "call-1": "approval-responded", "call-2": "input-available", "call-3": "input-available" });
  });

  it("a finished step's answer carried again by a later step's request: each send runs once, and nothing is refused", async () => {
    const { page, ran } = setup([[send("call-1", TO_ANA)], [send("call-2", TO_BEN)]]);
    await page.runSkill();
    await page.answer("call-1", true);
    expect(ran()).toEqual([["gmail_send", TO_ANA]]);
    // The first step is over, and the next step waits on its own card.
    expect(page.calls()).toEqual({ "call-1": "output-available", "call-2": "approval-requested" });

    // The request the page would not make: the second card answered yes,
    // with the first step's card put back as answered beside it.
    const held = JSON.parse(JSON.stringify(page.chat.messages)) as Array<{ parts: Part[] }>;
    for (const part of held[held.length - 1]!.parts) {
      if (part.toolCallId === "call-1") part.state = "approval-responded";
      if (part.toolCallId === "call-2") {
        part.state = "approval-responded";
        part.approval = { ...part.approval!, approved: true };
      }
    }
    const response = await POST(
      new NextRequest("http://localhost/api/playground/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: page.chat.id, messages: held, trigger: "submit-message" }),
      })
    );
    await response.text();

    expect(response.status).toBe(200);
    expect(ran()).toEqual([
      ["gmail_send", TO_ANA],
      ["gmail_send", TO_BEN],
    ]);
    expect(trackUnapprovedCall).not.toHaveBeenCalled();
    expect(trackSkillCallHeld).not.toHaveBeenCalled();
  });

  it("the first send declined and the second approved: only the second is sent", async () => {
    const { page, toolLists, ran } = setup([STEP]);
    await page.runSkill();
    await page.answer("call-1", false);
    expect(ran()).toEqual([["docs_create", DOC]]);
    expect(page.cards()).toEqual(["call-3"]);
    await page.answer("call-3", true);

    expect(ran()).toEqual([
      ["docs_create", DOC],
      ["gmail_send", TO_BEN],
    ]);
    expect(page.calls()).toEqual({ "call-1": "output-denied", "call-2": "output-available", "call-3": "output-available" });
    // The answer goes on after the second answer, in this order too.
    expect(page.text()).toBe("words 2");
    expectSkillLegs(3, toolLists);
  });

  it("a send to the person's own address beside a send to someone else: one card only", async () => {
    const { page, posts, toolLists, ran } = setup([[send("call-1", TO_ME), send("call-2", TO_ANA)]]);
    await page.runSkill();

    // The send to the person's own address needed nobody and has gone. The
    // other waits.
    expect(page.cards()).toEqual(["call-2"]);
    expect(ran()).toEqual([["gmail_send", TO_ME]]);

    await page.answer("call-2", true);
    expect(ran()).toEqual([
      ["gmail_send", TO_ME],
      ["gmail_send", TO_ANA],
    ]);
    expect(page.cards()).toEqual([]);
    expect(page.text()).toBe("words 2");
    // One card, so one answer: two requests in all.
    expect(posts).toHaveLength(2);
    expectSkillLegs(2, toolLists);
  });
});

describe("a watched skill run with the approval card off: the same step", () => {
  it("both sends are refused with the held-back sentence, the write of the person's own runs, and no card is shown", async () => {
    cardOn.mockReturnValue(false);
    const { page, posts, toolLists, ran } = setup([STEP]);
    await page.runSkill();

    expect(page.cards()).toEqual([]);
    expect(ran()).toEqual([["docs_create", DOC]]);
    expect(page.calls()).toEqual({ "call-1": "output-available", "call-2": "output-available", "call-3": "output-available" });
    expect(page.output("call-1")).toContain(HELD_FOR_APPROVAL_MESSAGE);
    expect(page.output("call-3")).toContain(HELD_FOR_APPROVAL_MESSAGE);
    expect(page.output("call-2")).not.toContain(HELD_FOR_APPROVAL_MESSAGE);
    expect(trackSkillCallHeld).toHaveBeenCalledTimes(2);
    // The answer goes on, in the one request.
    expect(page.text()).toBe("words 2");
    expect(posts).toHaveLength(1);
    expectSkillLegs(1, toolLists);
  });
});
