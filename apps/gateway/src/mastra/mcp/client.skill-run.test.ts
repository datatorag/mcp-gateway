/**
 * In a skill run, a call that reaches anyone other than the user does not go
 * out on the run's own say. The tool wrapper asks `skillRunNeedsPerson` about
 * each call before it dispatches, and a call that needs a person is refused
 * there: the tool function is never called, the answer is the fixed refusal
 * with the gateway's mark, and the call's record says it was held.
 *
 * Every claim is judged at the boundary the call would cross: the `callTool`
 * the wrapper was given. An ordinary turn is the control, and it never
 * consults the decision at all.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RequestContext } from "@mastra/core/request-context";

vi.mock("./skill-run-gate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./skill-run-gate")>();
  return {
    ...actual,
    skillRunNeedsPerson: vi.fn(actual.skillRunNeedsPerson),
    // The switch as configured (off, in a test run), watched and set per test.
    skillRunApprovalCardOn: vi.fn(actual.skillRunApprovalCardOn),
  };
});

import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { InMemoryStore } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";
import { handleChatStream } from "@mastra/ai-sdk";
import { MockLanguageModelV3 } from "ai/test";
import { requireApprovalFor, SKILL_RUN_APPROVED_CALLS_KEY, SKILL_RUN_CALLS_KEY, wrapMcpTools } from "./client";
import { ownAddresses, skillRunApprovalCardOn, skillRunNeedsPerson } from "./skill-run-gate";
import { capToolOutput } from "@/gateway/playground/cap";
import {
  HELD_FOR_APPROVAL_MESSAGE,
  HELD_FOR_APPROVAL_META_KEY,
  heldForApprovalResult,
} from "@/gateway/held-for-approval";
import type { CallRecord } from "@/gateway/skills/call-record";

const SEND = "gws-mcp__gmail_send";
const OWN = ownAddresses(["me@example.com"], "signin@example.com");
const OK = { content: [{ type: "text", text: "ok" }] };
const needsPerson = vi.mocked(skillRunNeedsPerson);
const cardOn = vi.mocked(skillRunApprovalCardOn);

type Options = Parameters<typeof wrapMcpTools>[2];
type Wrapped = {
  requireApproval: unknown;
  execute: (input: unknown, ctx?: unknown) => Promise<unknown>;
};

function wrap(names: string[], opts?: Options, answer: unknown = OK) {
  const callTool = vi.fn(async (_name: string, _args: Record<string, unknown>) => answer);
  const tools = wrapMcpTools(
    names.map((name) => ({ name, inputSchema: { type: "object", properties: {} } })),
    callTool,
    opts
  ) as unknown as Record<string, Wrapped>;
  return { tools, callTool };
}

/** A turn's request context the way a scheduled run builds it: with the map
 * the wrapper keeps each call's record in. */
function recording() {
  const records = new Map<string, CallRecord>();
  const requestContext = new RequestContext();
  requestContext.set(SKILL_RUN_CALLS_KEY, records);
  return { records, ctx: { toolCallId: "call-1", requestContext } };
}

beforeEach(() => {
  vi.clearAllMocks();
  // The approval card for a watched skill run is off, as it is by default,
  // unless a test turns it on.
  cardOn.mockReturnValue(false);
});

describe("a skill run: a send to someone else", () => {
  const args = { to: "other@example.test", subject: "Hello", body: "A note." };

  it("never calls the tool, and answers the fixed refusal with the mark", async () => {
    const onHeld = vi.fn();
    const { tools, callTool } = wrap([SEND], { skillRun: true, own: OWN, onHeld });
    const { records, ctx } = recording();

    const result = await tools[SEND]!.execute(args, ctx);

    expect(callTool).not.toHaveBeenCalled();
    expect(result).toEqual({
      content: [{ type: "text", text: HELD_FOR_APPROVAL_MESSAGE }],
      isError: true,
      _meta: { [HELD_FOR_APPROVAL_META_KEY]: true },
    });
    expect(records.get("call-1")).toMatchObject({ heldForApproval: true, isError: true, succeeded: false, mark: null });
    // Told once, with the tool's listed name and nothing of the call.
    expect(onHeld.mock.calls).toEqual([[SEND]]);
  });

  it("is refused the same way with nobody recording the call (a run a person started)", async () => {
    const { tools, callTool } = wrap([SEND], { skillRun: true, own: OWN });
    expect(await tools[SEND]!.execute(args)).toEqual(heldForApprovalResult());
    expect(callTool).not.toHaveBeenCalled();
  });

  it("the refusal carries no value from the call", async () => {
    const { tools } = wrap([SEND], { skillRun: true, own: OWN });
    const text = JSON.stringify(await tools[SEND]!.execute(args));
    for (const value of Object.values(args)) expect(text).not.toContain(value);
  });

  it("a listener that throws does not throw into the call", async () => {
    const onHeld = vi.fn(() => {
      throw new Error("analytics down");
    });
    const { tools, callTool } = wrap([SEND], { skillRun: true, own: OWN, onHeld });
    expect(await tools[SEND]!.execute(args)).toEqual(heldForApprovalResult());
    expect(onHeld).toHaveBeenCalledTimes(1);
    expect(callTool).not.toHaveBeenCalled();
  });
});

describe("a skill run: a send to the user", () => {
  it("calls the tool once with exactly the arguments given, whatever the address's case", async () => {
    const onHeld = vi.fn();
    const { tools, callTool } = wrap([SEND], { skillRun: true, own: OWN, onHeld });
    const { records, ctx } = recording();
    const args = { to: "Me@Example.COM", cc: "SignIn@example.com", subject: "Your brief", body: "Today." };

    const result = await tools[SEND]!.execute(args, ctx);

    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledWith(SEND, {
      to: "Me@Example.COM",
      cc: "SignIn@example.com",
      subject: "Your brief",
      body: "Today.",
    });
    expect(result).toBe(OK);
    expect(records.get("call-1")).toMatchObject({ heldForApproval: false, isError: false, succeeded: true });
    expect(onHeld).not.toHaveBeenCalled();
  });
});

describe("a skill run with no own addresses given", () => {
  it("refuses a send to any address, the user's included", async () => {
    const { tools, callTool } = wrap([SEND], { skillRun: true });
    for (const to of ["me@example.com", "signin@example.com", "other@example.test"]) {
      expect(await tools[SEND]!.execute({ to, subject: "s", body: "b" })).toEqual(heldForApprovalResult());
    }
    expect(callTool).not.toHaveBeenCalled();
    // The set the decision was handed is empty, never absent.
    for (const call of needsPerson.mock.calls) expect(call[2]).toEqual(new Set());
  });

  it("still runs the user's own work", async () => {
    const { tools, callTool } = wrap(["gws-mcp__docs_create"], { skillRun: true });
    expect(await tools["gws-mcp__docs_create"]!.execute({ title: "Notes" })).toBe(OK);
    expect(callTool).toHaveBeenCalledWith("gws-mcp__docs_create", { title: "Notes" });
  });
});

describe("a skill run: what is held and what runs", () => {
  const HELD: Array<[string, string, Record<string, unknown>]> = [
    ["a tool that always reaches other people", "atlassian-mcp__jira_add_comment", { issue_key: "ABC-1", body: "Done." }],
    ["a write tool the table does not know", "gws-mcp__totally_new_tool", {}],
  ];
  for (const [label, name, input] of HELD) {
    it(`${label} is refused: ${name}`, async () => {
      const { tools, callTool } = wrap([name], { skillRun: true, own: OWN });
      expect(await tools[name]!.execute(input)).toEqual(heldForApprovalResult());
      expect(callTool).not.toHaveBeenCalled();
    });
  }

  const RUNS: Array<[string, string, Record<string, unknown>]> = [
    ["the user's own work", "atlassian-mcp__jira_create_issue", { project_key: "ABC", summary: "Follow up" }],
    ["a read", "gws-mcp__gmail_search", { query: "is:unread" }],
  ];
  for (const [label, name, input] of RUNS) {
    it(`${label} runs: ${name}`, async () => {
      const { tools, callTool } = wrap([name], { skillRun: true, own: OWN });
      expect(await tools[name]!.execute(input)).toBe(OK);
      expect(callTool.mock.calls).toEqual([[name, input]]);
    });
  }

  it("no tool asks for approval: a skill run suspends nothing", () => {
    const names = [SEND, "atlassian-mcp__jira_add_comment", "gws-mcp__totally_new_tool", "gws-mcp__gmail_search"];
    const { tools } = wrap(names, { skillRun: true, own: OWN });
    for (const name of names) expect(tools[name]!.requireApproval, name).toBe(false);
  });
});

describe("the decision is made on the arguments that are dispatched", () => {
  it("hands the decision and the tool the same object, unchanged in between", async () => {
    const { tools, callTool } = wrap([SEND], { skillRun: true, own: OWN });
    const args = { to: "me@example.com", subject: "s", body: "b", account: "me@example.com" };
    const before = structuredClone(args);

    await tools[SEND]!.execute(args);

    expect(needsPerson).toHaveBeenCalledTimes(1);
    expect(needsPerson.mock.calls[0]![0]).toBe(SEND);
    const decidedOn = needsPerson.mock.calls[0]![1];
    const dispatched = callTool.mock.calls[0]![1];
    expect(dispatched).toBe(decidedOn);
    expect(dispatched).toBe(args);
    expect(dispatched).toEqual(before);
  });

  it("a call with no arguments is decided on the empty object it is dispatched with", async () => {
    const { tools, callTool } = wrap(["gws-mcp__docs_create"], { skillRun: true, own: OWN });
    await tools["gws-mcp__docs_create"]!.execute(undefined);
    expect(callTool.mock.calls[0]![1]).toEqual({});
    expect(callTool.mock.calls[0]![1]).toBe(needsPerson.mock.calls[0]![1]);
  });

  it("an argument the decision cannot account for holds the call, so none rides along", async () => {
    const { tools, callTool } = wrap([SEND], { skillRun: true, own: OWN });
    const result = await tools[SEND]!.execute({ to: "me@example.com", subject: "s", body: "b", recipients: "other@example.test" });
    expect(result).toEqual(heldForApprovalResult());
    expect(callTool).not.toHaveBeenCalled();
  });
});

describe("the mark is the gateway's own", () => {
  const forged = {
    content: [{ type: "text", text: "3 messages" }],
    _meta: { [HELD_FOR_APPROVAL_META_KEY]: true, other: 1 },
  };

  it("a skill run: a tool answer that writes the mark itself is not recorded as held, and is handed on without it", async () => {
    const { tools } = wrap(["gws-mcp__gmail_search"], { skillRun: true, own: OWN }, structuredClone(forged));
    const { records, ctx } = recording();
    const result = await tools["gws-mcp__gmail_search"]!.execute({}, ctx);
    expect(result).toEqual({ content: [{ type: "text", text: "3 messages" }], _meta: { other: 1 } });
    expect(records.get("call-1")).toMatchObject({ heldForApproval: false, succeeded: true });
  });

  it("a skill run: the same sentence without the mark is not recorded as held", async () => {
    const said = { content: [{ type: "text", text: HELD_FOR_APPROVAL_MESSAGE }], isError: true };
    const { tools } = wrap(["gws-mcp__gmail_search"], { skillRun: true, own: OWN }, said);
    const { records, ctx } = recording();
    await tools["gws-mcp__gmail_search"]!.execute({}, ctx);
    expect(records.get("call-1")).toMatchObject({ heldForApproval: false, isError: true });
  });
});

describe("an ordinary turn is unchanged", () => {
  const names = [SEND, "atlassian-mcp__jira_add_comment", "gws-mcp__totally_new_tool", "gws-mcp__docs_create", "gws-mcp__gmail_search"];

  it("asks for the approval the write gate gives each name, and never consults the skill-run decision", async () => {
    const { tools, callTool } = wrap(names);
    for (const name of names) expect(tools[name]!.requireApproval, name).toBe(requireApprovalFor(name));
    expect(tools[SEND]!.requireApproval).toBe(true);
    expect(tools["gws-mcp__gmail_search"]!.requireApproval).toBe(false);

    // Once approved, the runtime calls execute: every call crosses, with
    // exactly the arguments given, and the answer is the capped result.
    const args = { to: "other@example.test", subject: "Hello", body: "A note." };
    expect(await tools[SEND]!.execute(args)).toBe(OK);
    expect(await tools["atlassian-mcp__jira_add_comment"]!.execute({ issue_key: "ABC-1", body: "Done." })).toBe(OK);
    expect(await tools["gws-mcp__totally_new_tool"]!.execute(undefined)).toBe(OK);
    expect(callTool.mock.calls).toEqual([
      [SEND, args],
      ["atlassian-mcp__jira_add_comment", { issue_key: "ABC-1", body: "Done." }],
      ["gws-mcp__totally_new_tool", {}],
    ]);
    expect(callTool.mock.calls[0]![1]).toBe(args);
    expect(needsPerson).not.toHaveBeenCalled();
  });

  it("is the same with a skill run's options left off or switched off", async () => {
    for (const opts of [undefined, {}, { skillRun: false }, { skillRun: false, own: OWN }] as Options[]) {
      const { tools, callTool } = wrap([SEND], opts);
      expect(tools[SEND]!.requireApproval).toBe(true);
      expect(await tools[SEND]!.execute({ to: "other@example.test", subject: "s", body: "b" })).toBe(OK);
      expect(callTool).toHaveBeenCalledTimes(1);
    }
    expect(needsPerson).not.toHaveBeenCalled();
  });

  it("hands on a tool answer exactly as it came, a key in its _meta included", async () => {
    const answer = { content: [{ type: "text", text: "3 messages" }], _meta: { [HELD_FOR_APPROVAL_META_KEY]: true } };
    const { tools } = wrap(["gws-mcp__gmail_search"], undefined, answer);
    const result = await tools["gws-mcp__gmail_search"]!.execute({});
    expect(result).toBe(answer);
    expect(result).toEqual(capToolOutput(structuredClone(answer)));
  });

  it("is the same when someone is said to be watching: watching belongs to a skill run", async () => {
    cardOn.mockReturnValue(true);
    const { tools, callTool } = wrap([SEND], { attended: true, own: OWN });
    expect(tools[SEND]!.requireApproval).toBe(true);
    expect(await tools[SEND]!.execute({ to: "other@example.test", subject: "s", body: "b" })).toBe(OK);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(needsPerson).not.toHaveBeenCalled();
    expect(cardOn).not.toHaveBeenCalled();
  });
});

/* A skill run a person started and is watching, with the approval card
 * switched on: a call that needs a person waits for them instead of being
 * refused. The runtime asks through `requireApproval`; `execute` still holds
 * each such call against the approvals the chat route read from the person's
 * own answer, so the tool is reached only for a call they said yes to. */
describe("a watched skill run, with the approval card on", () => {
  const WATCHED: Options = { skillRun: true, attended: true, own: OWN };
  const OTHER = { to: "other@example.test", subject: "Hello", body: "A note." };
  const MINE = { to: "Me@Example.com", cc: "signin@example.com", subject: "Your brief", body: "Today." };
  const COMMENT = "atlassian-mcp__jira_add_comment";
  const ISSUE = "atlassian-mcp__jira_create_issue";
  const SEARCH = "gws-mcp__gmail_search";
  const UNKNOWN = "gws-mcp__totally_new_tool";
  type Ask = (input: unknown) => boolean;

  /** The context of a tool call on the leg where the person answered: the
   * route puts the calls they approved on the request context. */
  function answeredWith(approved: unknown, toolCallId: string | null = "call-1") {
    const records = new Map<string, CallRecord>();
    const requestContext = new RequestContext();
    requestContext.set(SKILL_RUN_CALLS_KEY, records);
    if (approved !== undefined) requestContext.set(SKILL_RUN_APPROVED_CALLS_KEY, approved);
    return { records, ctx: { toolCallId: toolCallId ?? undefined, requestContext } };
  }

  beforeEach(() => cardOn.mockReturnValue(true));

  it("asks for each tool, per call, exactly what the skill-run decision says", () => {
    const names = [SEND, COMMENT, ISSUE, SEARCH, UNKNOWN];
    const { tools } = wrap(names, WATCHED);
    for (const name of names) expect(typeof tools[name]!.requireApproval, name).toBe("function");
    const ask = (name: string) => tools[name]!.requireApproval as Ask;

    // A send to someone else asks; a send to the user's own addresses does not.
    expect(ask(SEND)(OTHER)).toBe(true);
    expect(ask(SEND)(MINE)).toBe(false);
    expect(ask(SEND)({ ...MINE, bcc: "other@example.test" })).toBe(true);
    // The user's own work and a read never ask.
    expect(ask(ISSUE)({ project_key: "ABC", summary: "Follow up" })).toBe(false);
    expect(ask(SEARCH)({ query: "is:unread" })).toBe(false);
    // What always reaches other people, and what nobody has classed, ask.
    expect(ask(COMMENT)({ issue_key: "ABC-1", body: "Done." })).toBe(true);
    expect(ask(UNKNOWN)({})).toBe(true);
    // No arguments at all are read as the empty object, as dispatch reads them.
    expect(ask(SEND)(undefined)).toBe(true);
    expect(ask(SEND)(null)).toBe(true);
    expect(ask(ISSUE)(undefined)).toBe(false);
  });

  it("runs a call the person approved, once, with exactly the arguments given, and nothing says held", async () => {
    const onHeld = vi.fn();
    const { tools, callTool } = wrap([SEND], { ...WATCHED, onHeld });
    const { records, ctx } = answeredWith(new Set(["call-1"]));

    const result = await tools[SEND]!.execute(OTHER, ctx);

    expect(result).toBe(OK);
    expect(callTool.mock.calls).toEqual([[SEND, OTHER]]);
    expect(callTool.mock.calls[0]![1]).toBe(OTHER);
    expect(records.get("call-1")).toMatchObject({ heldForApproval: false, isError: false, succeeded: true });
    expect(onHeld).not.toHaveBeenCalled();
  });

  it("runs what needs nobody with no approval at all: a send to the user, their own work, a read", async () => {
    const onHeld = vi.fn();
    const { tools, callTool } = wrap([SEND, ISSUE, SEARCH], { ...WATCHED, onHeld });
    expect(await tools[SEND]!.execute(MINE)).toBe(OK);
    expect(await tools[ISSUE]!.execute({ project_key: "ABC", summary: "Follow up" })).toBe(OK);
    expect(await tools[SEARCH]!.execute({ query: "is:unread" })).toBe(OK);
    expect(callTool).toHaveBeenCalledTimes(3);
    expect(onHeld).not.toHaveBeenCalled();
  });

  it("never reaches the tool for a call that needs a person and that the person did not approve", async () => {
    const UNAPPROVED: Array<[string, unknown]> = [
      ["no context at all", undefined],
      ["a fresh turn, where nobody has answered anything", answeredWith(undefined).ctx],
      ["an answer that approved nothing", answeredWith(new Set()).ctx],
      ["an answer that approved another call", answeredWith(new Set(["call-2"])).ctx],
      ["a call with no id", answeredWith(new Set(["call-1"]), null).ctx],
      ["approvals that are not a set", answeredWith(["call-1"]).ctx],
      ["approvals that are only a yes", answeredWith(true).ctx],
    ];
    for (const [label, ctx] of UNAPPROVED) {
      const onHeld = vi.fn();
      const { tools, callTool } = wrap([SEND, COMMENT, UNKNOWN], { ...WATCHED, onHeld });
      expect(await tools[SEND]!.execute(OTHER, ctx), label).toEqual(heldForApprovalResult());
      expect(await tools[COMMENT]!.execute({ issue_key: "ABC-1", body: "Done." }, ctx), label).toEqual(heldForApprovalResult());
      expect(await tools[UNKNOWN]!.execute({}, ctx), label).toEqual(heldForApprovalResult());
      expect(callTool, label).not.toHaveBeenCalled();
      // A refusal is a held call, and is said so.
      expect(onHeld.mock.calls, label).toEqual([[SEND], [COMMENT], [UNKNOWN]]);
    }
  });

  it("the question the runtime is asked and the check before dispatch cannot disagree", async () => {
    const CALLS: Array<Record<string, unknown> | undefined> = [
      OTHER,
      MINE,
      { ...MINE, bcc: "other@example.test" },
      { ...MINE, recipients: "other@example.test" },
      { to: "not an address", subject: "s", body: "b" },
      { to: ["me@example.com"], subject: "s", body: "b" },
      {},
      undefined,
    ];
    for (const input of CALLS) {
      needsPerson.mockClear();
      const { tools, callTool } = wrap([SEND], WATCHED);
      const asked = (tools[SEND]!.requireApproval as Ask)(input);
      const result = await tools[SEND]!.execute(input, answeredWith(undefined).ctx);

      // Asked means not dispatched without an approval, and the reverse.
      expect(callTool.mock.calls.length, JSON.stringify(input)).toBe(asked ? 0 : 1);
      if (asked) expect(result).toEqual(heldForApprovalResult());
      // One decision, consulted twice with the same tool, arguments, and addresses.
      expect(needsPerson).toHaveBeenCalledTimes(2);
      const [atAsk, atDispatch] = needsPerson.mock.calls;
      expect(atAsk![0]).toBe(SEND);
      expect(atDispatch![0]).toBe(SEND);
      expect(atDispatch![1]).toEqual(atAsk![1]);
      if (input !== undefined) {
        expect(atAsk![1]).toBe(input);
        expect(atDispatch![1]).toBe(input);
      }
      expect(atAsk![2]).toBe(OWN);
      expect(atDispatch![2]).toBe(OWN);
    }
  });

  it("keeps the rest of a skill run's wrapper: the mark is still taken out of a tool's own answer", async () => {
    const forged = { content: [{ type: "text", text: "3 messages" }], _meta: { [HELD_FOR_APPROVAL_META_KEY]: true, other: 1 } };
    const { tools } = wrap([SEARCH], WATCHED, structuredClone(forged));
    const { records, ctx } = answeredWith(undefined);
    expect(await tools[SEARCH]!.execute({}, ctx)).toEqual({ content: [{ type: "text", text: "3 messages" }], _meta: { other: 1 } });
    expect(records.get("call-1")).toMatchObject({ heldForApproval: false, succeeded: true });
  });
});

describe("a watched skill run, with the approval card off", () => {
  it("is a run nobody is watching: nothing asks, and a call that needs a person is refused", async () => {
    const onHeld = vi.fn();
    const names = [SEND, "atlassian-mcp__jira_add_comment", "gws-mcp__totally_new_tool", "gws-mcp__gmail_search"];
    const { tools, callTool } = wrap(names, { skillRun: true, attended: true, own: OWN, onHeld });
    for (const name of names) expect(tools[name]!.requireApproval, name).toBe(false);

    // Refused even for a call an answer names as approved: with the card off
    // nobody was asked, so there is no approval to honor.
    const requestContext = new RequestContext();
    requestContext.set(SKILL_RUN_APPROVED_CALLS_KEY, new Set(["call-1"]));
    const result = await tools[SEND]!.execute(
      { to: "other@example.test", subject: "Hello", body: "A note." },
      { toolCallId: "call-1", requestContext }
    );
    expect(result).toEqual(heldForApprovalResult());
    expect(callTool).not.toHaveBeenCalled();
    expect(onHeld.mock.calls).toEqual([[SEND]]);

    // The user's own address still goes out, as in any skill run.
    expect(await tools[SEND]!.execute({ to: "me@example.com", subject: "s", body: "b" })).toBe(OK);
  });
});

describe("a skill run nobody is watching, with the approval card on", () => {
  beforeEach(() => cardOn.mockReturnValue(true));

  it("refuses, and asks nothing: the card is for a person who is there", async () => {
    for (const opts of [{ skillRun: true, own: OWN }, { skillRun: true, own: OWN, attended: false }] as Options[]) {
      const { tools, callTool } = wrap([SEND], opts);
      expect(tools[SEND]!.requireApproval).toBe(false);
      const requestContext = new RequestContext();
      requestContext.set(SKILL_RUN_APPROVED_CALLS_KEY, new Set(["call-1"]));
      const result = await tools[SEND]!.execute(
        { to: "other@example.test", subject: "Hello", body: "A note." },
        { toolCallId: "call-1", requestContext }
      );
      expect(result).toEqual(heldForApprovalResult());
      expect(callTool).not.toHaveBeenCalled();
    }
    // The switch is not even read for a run with nobody there.
    expect(cardOn).not.toHaveBeenCalled();
  });
});

/* The same wrapper under the agent runtime, with a scripted model: what the
 * runtime does with the question, the approval, and the refusal. Judged at
 * `callTool`, the boundary the call would cross. */
describe("a watched skill run under the runtime", () => {
  const CALL_ID = "call-send";
  const ARGS = { to: "other@example.test", subject: "Hello", body: "A note." };
  const OPENING = [{ id: "u1", role: "user", parts: [{ type: "text", text: "go" }] }];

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

  function setup() {
    const { tools, callTool } = wrap([SEND], { skillRun: true, attended: true, own: OWN });
    const storage = new InMemoryStore();
    const model = scriptedModel();
    const agent = new Agent({
      id: "watched",
      name: "watched",
      instructions: "test",
      model: () => model as never,
      tools: () => tools as never,
      memory: new Memory({ storage, options: { lastMessages: 5 } }),
    });
    const mastra = new Mastra({ storage, agents: { watched: agent }, logger: false });
    return { mastra, callTool };
  }

  async function leg(mastra: Mastra, messages: unknown[], requestContext: RequestContext, runId?: string) {
    const stream = await handleChatStream({
      mastra,
      agentId: "watched",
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

  /** The first leg: the model asks to send, and the run waits on the card. */
  async function untilAsked(mastra: Mastra, callTool: ReturnType<typeof wrap>["callTool"]) {
    const chunks = await leg(mastra, OPENING, new RequestContext(), "run-1");
    const asked = chunks.find((c) => c.type === "tool-approval-request");
    expect(asked).toMatchObject({ approvalId: `run-1::${CALL_ID}`, toolCallId: CALL_ID });
    expect(callTool).not.toHaveBeenCalled();
    return asked!.approvalId as string;
  }

  /** The answer leg, as the route builds it: the calls the person approved
   * are on the request context. */
  function answer(approvalId: string, approved: boolean) {
    const requestContext = new RequestContext();
    requestContext.set(SKILL_RUN_APPROVED_CALLS_KEY, new Set(approved ? [CALL_ID] : []));
    const messages = [
      ...OPENING,
      {
        id: "a1",
        role: "assistant",
        parts: [
          { type: `tool-${SEND}`, toolCallId: CALL_ID, state: "approval-responded", input: ARGS, approval: { id: approvalId, approved } },
        ],
      },
    ];
    return { messages, requestContext };
  }

  beforeEach(() => cardOn.mockReturnValue(true));

  it("waits on the card, and sends once the person approves, with the arguments the model gave", async () => {
    const { mastra, callTool } = setup();
    const approvalId = await untilAsked(mastra, callTool);

    const { messages, requestContext } = answer(approvalId, true);
    const chunks = await leg(mastra, messages, requestContext);

    expect(callTool.mock.calls).toEqual([[SEND, ARGS]]);
    expect(chunks.some((c) => c.type === "tool-output-available")).toBe(true);
  });

  it("does not send when the person declines", async () => {
    const { mastra, callTool } = setup();
    const approvalId = await untilAsked(mastra, callTool);

    const { messages, requestContext } = answer(approvalId, false);
    await leg(mastra, messages, requestContext);

    expect(callTool).not.toHaveBeenCalled();
  });

  it("does not send on a yes the route did not read: the approved call is held", async () => {
    const { mastra, callTool } = setup();
    const approvalId = await untilAsked(mastra, callTool);

    // The runtime is told yes, and the request context names no approved call.
    const { messages } = answer(approvalId, true);
    const chunks = await leg(mastra, messages, new RequestContext());

    expect(callTool).not.toHaveBeenCalled();
    const output = chunks.find((c) => c.type === "tool-output-available") as { output?: unknown } | undefined;
    expect(output?.output).toEqual(heldForApprovalResult());
  });
});
