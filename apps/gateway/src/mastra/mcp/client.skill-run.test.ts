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
    // The switch, watched: the wrapper never reads it. Whether a run asks is
    // the resolver's to say, and the wrapper is told.
    skillRunApprovalCardOn: vi.fn(actual.skillRunApprovalCardOn),
  };
});

import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { InMemoryStore } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";
import { handleChatStream } from "@mastra/ai-sdk";
import { MockLanguageModelV3 } from "ai/test";
import {
  APPROVED_CALL_RUNS_KEY,
  APPROVED_CALLS_KEY,
  approvedCallsOnly,
  NEVER_STEPS_ALLOWED_KEY,
  requireApprovalFor,
  SKILL_RUN_CALLS_KEY,
  UNAPPROVED_CALL_MESSAGE,
  USER_ID_CONTEXT_KEY,
  wrapMcpTools,
} from "./client";
import { resetRunRegistry } from "@/gateway/playground/run-registry";
import { ownAddresses, skillRunApprovalCardOn, skillRunNeedsPerson } from "./skill-run-gate";
import { capToolOutput } from "@/gateway/playground/cap";
import {
  APPROVAL_NOT_MATCHED_MESSAGE,
  HELD_FOR_APPROVAL_MESSAGE,
  HELD_FOR_APPROVAL_META_KEY,
  NEVER_IN_SKILL_RUN_MESSAGE,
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

/** The refusal of a call that needs approval and has none this request. */
const UNAPPROVED = { content: [{ type: "text", text: UNAPPROVED_CALL_MESSAGE }], isError: true };

/** The answer a step a skill run never takes gets on a leg that is not a
 * skill run's and that nothing vouches for: its own sentence, the error
 * flag, and the mark every held call carries. */
const NOT_MATCHED = {
  content: [{ type: "text", text: APPROVAL_NOT_MATCHED_MESSAGE }],
  isError: true,
  _meta: { [HELD_FOR_APPROVAL_META_KEY]: true },
};

/** A skill run that asks, as the resolver builds it: the wrapper told to
 * ask, and its tools held to the approvals the request verified. */
function wrapAsking(names: string[], opts?: Options, answer: unknown = OK) {
  const { tools: wrapped, callTool } = wrap(names, { skillRun: true, asksPerson: true, own: OWN, ...opts }, answer);
  const onUnapproved = vi.fn();
  const tools = approvedCallsOnly(wrapped as never, onUnapproved) as unknown as Record<string, Wrapped>;
  return { tools, wrapped, callTool, onUnapproved };
}

/** A turn's request context the way a scheduled run builds it: with the map
 * the wrapper keeps each call's record in. */
function recording() {
  const records = new Map<string, CallRecord>();
  const requestContext = new RequestContext();
  requestContext.set(SKILL_RUN_CALLS_KEY, records);
  return { records, ctx: { toolCallId: "call-1", requestContext } };
}

/** Puts on a request's context what the chat route puts there for the
 * calls a person approved: who the request runs as, the calls, and the run
 * each was approved under. Anything that is not a set of call ids is put
 * there as it is, with no run beside it. */
function approve(requestContext: RequestContext, approved: unknown, run: string = "run-1") {
  requestContext.set(USER_ID_CONTEXT_KEY, "user-1");
  requestContext.set(APPROVED_CALLS_KEY, approved);
  if (approved instanceof Set) {
    requestContext.set(APPROVED_CALL_RUNS_KEY, new Map([...approved].map((id) => [id, new Set([run])])));
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  // The record of dispatched calls is the process's: each test starts from none.
  resetRunRegistry();
  // On, so a wrapper that read the switch itself would show.
  cardOn.mockReturnValue(true);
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

  it("is the same when it is told to ask: asking belongs to a skill run", async () => {
    const { tools, callTool } = wrap([SEND], { asksPerson: true, own: OWN });
    expect(tools[SEND]!.requireApproval).toBe(true);
    expect(await tools[SEND]!.execute({ to: "other@example.test", subject: "s", body: "b" })).toBe(OK);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(needsPerson).not.toHaveBeenCalled();
  });

  it("the wrapper never reads the switch, in any mode", async () => {
    for (const opts of [undefined, { skillRun: true, own: OWN }, { skillRun: true, asksPerson: true, own: OWN }] as Options[]) {
      const { tools } = wrap([SEND], opts);
      await tools[SEND]!.execute({ to: "me@example.com", subject: "s", body: "b" });
    }
    expect(cardOn).not.toHaveBeenCalled();
  });
});

/* A skill run that asks the person watching it: a call that needs a person
 * waits for them instead of being refused by rule. The runtime asks through
 * `requireApproval`, and the set is held to the approvals the request
 * verified exactly as an ordinary turn's is, so the tool is reached only for
 * a call they said yes to. A call with no approval gets the ordinary
 * refusal, not the skill run's own: somebody was asked. */
describe("a skill run that asks", () => {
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
    if (approved !== undefined) approve(requestContext, approved);
    return { records, ctx: { toolCallId: toolCallId ?? undefined, requestContext } };
  }

  it("asks for each tool, per call, exactly what the skill-run decision says", () => {
    const names = [SEND, COMMENT, ISSUE, SEARCH, UNKNOWN];
    const { tools, wrapped } = wrapAsking(names);
    // The question the runtime reads is the wrapper's own, untouched.
    for (const name of names) expect(tools[name]!.requireApproval, name).toBe(wrapped[name]!.requireApproval);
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

  it("runs a call the person approved, once, with exactly the arguments given, and nothing says held or refused", async () => {
    const onHeld = vi.fn();
    const { tools, callTool, onUnapproved } = wrapAsking([SEND], { onHeld });
    const { records, ctx } = answeredWith(new Set(["call-1"]));

    const result = await tools[SEND]!.execute(OTHER, ctx);

    expect(result).toBe(OK);
    expect(callTool.mock.calls).toEqual([[SEND, OTHER]]);
    expect(callTool.mock.calls[0]![1]).toBe(OTHER);
    expect(records.get("call-1")).toMatchObject({ heldForApproval: false, isError: false, succeeded: true });
    expect(onHeld).not.toHaveBeenCalled();
    expect(onUnapproved).not.toHaveBeenCalled();
  });

  it("runs what needs nobody with no approval at all: a send to the user, their own work, a read", async () => {
    const onHeld = vi.fn();
    const { tools, callTool, onUnapproved } = wrapAsking([SEND, ISSUE, SEARCH], { onHeld });
    expect(await tools[SEND]!.execute(MINE)).toBe(OK);
    expect(await tools[ISSUE]!.execute({ project_key: "ABC", summary: "Follow up" })).toBe(OK);
    expect(await tools[SEARCH]!.execute({ query: "is:unread" })).toBe(OK);
    expect(callTool).toHaveBeenCalledTimes(3);
    expect(onHeld).not.toHaveBeenCalled();
    expect(onUnapproved).not.toHaveBeenCalled();
  });

  it("never reaches the tool for a call that needs a person and that the person did not approve", async () => {
    const NOT_APPROVED: Array<[string, unknown]> = [
      ["no context at all", undefined],
      ["a fresh turn, where nobody has answered anything", answeredWith(undefined).ctx],
      ["an answer that approved nothing", answeredWith(new Set()).ctx],
      ["an answer that approved another call", answeredWith(new Set(["call-2"])).ctx],
      ["a call with no id", answeredWith(new Set(["call-1"]), null).ctx],
      ["approvals that are not a set", answeredWith(["call-1"]).ctx],
      ["approvals that are only a yes", answeredWith(true).ctx],
    ];
    for (const [label, ctx] of NOT_APPROVED) {
      const onHeld = vi.fn();
      const { tools, callTool, onUnapproved } = wrapAsking([SEND, COMMENT, UNKNOWN], { onHeld });
      expect(await tools[SEND]!.execute(OTHER, ctx), label).toEqual(UNAPPROVED);
      expect(await tools[COMMENT]!.execute({ issue_key: "ABC-1", body: "Done." }, ctx), label).toEqual(UNAPPROVED);
      expect(await tools[UNKNOWN]!.execute({}, ctx), label).toEqual(UNAPPROVED);
      expect(callTool, label).not.toHaveBeenCalled();
      // Each is told as a call with no approval, and none as held by rule.
      expect(onUnapproved.mock.calls, label).toEqual([[SEND], [COMMENT], [UNKNOWN]]);
      expect(onHeld, label).not.toHaveBeenCalled();
    }
  });

  it("the wrapper alone refuses nothing when it asks: the hold is the set's, around it", async () => {
    const { tools, callTool } = wrap([SEND], { skillRun: true, asksPerson: true, own: OWN });
    expect(typeof tools[SEND]!.requireApproval).toBe("function");
    expect(await tools[SEND]!.execute(OTHER)).toBe(OK);
    expect(callTool).toHaveBeenCalledTimes(1);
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
      const { tools, callTool } = wrapAsking([SEND]);
      const asked = (tools[SEND]!.requireApproval as Ask)(input);
      const result = await tools[SEND]!.execute(input, answeredWith(undefined).ctx);

      // Asked means not dispatched without an approval, and the reverse.
      expect(callTool.mock.calls.length, JSON.stringify(input)).toBe(asked ? 0 : 1);
      if (asked) expect(result).toEqual(UNAPPROVED);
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
    const { tools } = wrapAsking([SEARCH], undefined, structuredClone(forged));
    const { records, ctx } = answeredWith(undefined);
    expect(await tools[SEARCH]!.execute({}, ctx)).toEqual({ content: [{ type: "text", text: "3 messages" }], _meta: { other: 1 } });
    expect(records.get("call-1")).toMatchObject({ heldForApproval: false, succeeded: true });
  });
});

/* A skill run that does not ask: nobody is watching it, or the approval card
 * is switched off. Nothing asks, and a call that needs a person is refused
 * by the run's own rule, in the rule's own words. */
describe("a skill run that does not ask", () => {
  it("asks nothing, and refuses by rule even a call an answer names as approved", async () => {
    const names = [SEND, "atlassian-mcp__jira_add_comment", "gws-mcp__totally_new_tool", "gws-mcp__gmail_search"];
    for (const opts of [{ skillRun: true, own: OWN }, { skillRun: true, own: OWN, asksPerson: false }] as Options[]) {
      const onHeld = vi.fn();
      const { tools, callTool } = wrap(names, { ...opts, onHeld });
      for (const name of names) expect(tools[name]!.requireApproval, name).toBe(false);

      // Nobody was asked, so there is no approval to honor.
      const requestContext = new RequestContext();
      requestContext.set(APPROVED_CALLS_KEY, new Set(["call-1"]));
      const result = await tools[SEND]!.execute(
        { to: "other@example.test", subject: "Hello", body: "A note." },
        { toolCallId: "call-1", requestContext }
      );
      expect(result).toEqual(heldForApprovalResult());
      expect(callTool).not.toHaveBeenCalled();
      expect(onHeld.mock.calls).toEqual([[SEND]]);

      // The user's own address still goes out, as in any skill run.
      expect(await tools[SEND]!.execute({ to: "me@example.com", subject: "s", body: "b" })).toBe(OK);
    }
  });

  it("is not changed by being held to approvals: nothing in it asks, so nothing in it is held", async () => {
    const { tools: wrapped, callTool } = wrap([SEND], { skillRun: true, own: OWN });
    const onUnapproved = vi.fn();
    const tools = approvedCallsOnly(wrapped as never, onUnapproved) as unknown as Record<string, Wrapped>;
    expect(tools[SEND]).toBe(wrapped[SEND]);
    expect(await tools[SEND]!.execute({ to: "other@example.test", subject: "s", body: "b" })).toEqual(heldForApprovalResult());
    expect(onUnapproved).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });
});

/* The same wrapper under the agent runtime, with a scripted model: what the
 * runtime does with the question, the approval, and the refusal. Judged at
 * `callTool`, the boundary the call would cross. */
describe("a skill run that asks, under the runtime", () => {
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
    const { tools, callTool } = wrapAsking([SEND]);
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
    approve(requestContext, new Set(approved ? [CALL_ID] : []));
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

  it("does not send on a yes the route did not read: the call is refused for want of an approval", async () => {
    const { mastra, callTool } = setup();
    const approvalId = await untilAsked(mastra, callTool);

    // The runtime is told yes, and the request context names no approved call.
    const { messages } = answer(approvalId, true);
    const chunks = await leg(mastra, messages, new RequestContext());

    expect(callTool).not.toHaveBeenCalled();
    const output = chunks.find((c) => c.type === "tool-output-available") as { output?: unknown } | undefined;
    expect(output?.output).toEqual(UNAPPROVED);
  });
});

/* A call a skill run never makes. In a skill run a rename and a move to the
 * Trash are the user's own work and show no card, so a card on a later delete
 * for good would carry a name the run itself may have set. The table classes
 * the delete `never`: every skill run holds it back, in the run's own words,
 * asks nobody, and no approval lets it through. */
describe("a skill run never deletes for good", () => {
  const DELETE = "gws-mcp__drive_delete_trashed_file";
  const RENAME = "gws-mcp__drive_rename_file";
  const ARGS = { file_id: "fake-file-id-0123456789", expected_name: "Fixture plan to delete.txt" };
  /** The answer a step a skill run never takes gets: its own sentence, the
   * error flag, and the mark every held call carries. */
  const NEVER_TAKEN = {
    content: [{ type: "text", text: NEVER_IN_SKILL_RUN_MESSAGE }],
    isError: true,
    _meta: { [HELD_FOR_APPROVAL_META_KEY]: true },
  };

  type Mode ={ tools: Record<string, Wrapped>; callTool: ReturnType<typeof vi.fn>; onHeld: ReturnType<typeof vi.fn>; onUnapproved?: ReturnType<typeof vi.fn> };
  const MODES: Array<[string, () => Mode]> = [
    [
      "nobody is watching",
      () => {
        const onHeld = vi.fn();
        return { ...wrap([DELETE, RENAME], { skillRun: true, own: OWN, onHeld }), onHeld };
      },
    ],
    [
      "a person is watching and the approval card is off",
      () => {
        const onHeld = vi.fn();
        return { ...wrap([DELETE, RENAME], { skillRun: true, asksPerson: false, own: OWN, onHeld }), onHeld };
      },
    ],
    [
      "a person is watching and the approval card is on",
      () => {
        const onHeld = vi.fn();
        return { ...wrapAsking([DELETE, RENAME], { onHeld }), onHeld };
      },
    ],
  ];

  describe.each(MODES)("when %s", (_label, build) => {
    it("the call is held back, never dispatched, with no card and one held event", async () => {
      const { tools, callTool, onHeld, onUnapproved } = build();
      // No card: nothing asks, in any mode.
      expect(tools[DELETE]!.requireApproval).toBe(false);
      const { records, ctx } = recording();

      const result = await tools[DELETE]!.execute(ARGS, ctx);

      // In its own words, with the same mark a held send carries.
      expect(result).toEqual(NEVER_TAKEN);
      expect(callTool).not.toHaveBeenCalled();
      expect(onHeld.mock.calls).toEqual([[DELETE]]);
      // Held by the run's rule, not refused for want of an approval.
      if (onUnapproved) expect(onUnapproved).not.toHaveBeenCalled();
      expect(records.get("call-1")).toMatchObject({ heldForApproval: true, isError: true, succeeded: false, mark: null });
    });

    it("the held-back answer and the held event name no file", async () => {
      const { tools, onHeld } = build();
      const said = JSON.stringify(await tools[DELETE]!.execute(ARGS, recording().ctx));
      expect(said).toContain(NEVER_IN_SKILL_RUN_MESSAGE);
      // Not the sentence for a send: this call would reach nobody.
      expect(said).not.toContain(HELD_FOR_APPROVAL_MESSAGE);
      expect(said).not.toContain("reach someone");
      for (const value of Object.values(ARGS)) {
        expect(said).not.toContain(value);
        expect(JSON.stringify(onHeld.mock.calls)).not.toContain(value);
      }
      // The event is told the tool's listed name and nothing else.
      expect(onHeld.mock.calls).toEqual([[DELETE]]);
    });

    it("an approval posted for that call does not let it through, and is not used", async () => {
      const { tools, callTool, onHeld } = build();
      const approved = new Set(["call-1"]);
      const requestContext = new RequestContext();
      requestContext.set(APPROVED_CALLS_KEY, approved);

      const result = await tools[DELETE]!.execute(ARGS, { toolCallId: "call-1", requestContext });

      expect(result).toEqual(NEVER_TAKEN);
      expect(callTool).not.toHaveBeenCalled();
      expect(onHeld.mock.calls).toEqual([[DELETE]]);
      // Nothing read the approval: it is still there, and it was for nothing.
      expect([...approved]).toEqual(["call-1"]);
    });

    it("the person's own work beside it still runs with no card", async () => {
      const { tools, callTool, onHeld } = build();
      const rename = { file_id: "fake-file-id-0123456789", name: "Fixture plan to delete.txt" };
      expect(await tools[RENAME]!.execute(rename)).toBe(OK);
      expect(callTool.mock.calls).toEqual([[RENAME, rename]]);
      expect(onHeld).not.toHaveBeenCalled();
    });
  });

  it("a send held back in the same run keeps the sentence for a send: each held call names its own cause", async () => {
    const onHeld = vi.fn();
    const { tools, callTool } = wrap([SEND, DELETE], { skillRun: true, own: OWN, onHeld });

    const send = await tools[SEND]!.execute({ to: "other@example.test", subject: "s", body: "b" });
    const gone = await tools[DELETE]!.execute(ARGS);

    expect(send).toEqual(heldForApprovalResult());
    expect(JSON.stringify(send)).toContain(HELD_FOR_APPROVAL_MESSAGE);
    expect(JSON.stringify(send)).not.toContain(NEVER_IN_SKILL_RUN_MESSAGE);
    expect(gone).toEqual(NEVER_TAKEN);
    expect(callTool).not.toHaveBeenCalled();
    // Both are held calls to everything that reads the mark or the event.
    expect(onHeld.mock.calls).toEqual([[SEND], [DELETE]]);
  });

  it("in a run that asks, the tool is handed on untouched: there is no question for an answer to meet", () => {
    const { tools, wrapped } = wrapAsking([DELETE, SEND]);
    expect(tools[DELETE]).toBe(wrapped[DELETE]);
    // The control: a send still asks per call, and is held to its answer.
    expect(typeof tools[SEND]!.requireApproval).toBe("function");
    expect(tools[SEND]).not.toBe(wrapped[SEND]);
  });

  /* A leg that is not a skill run's takes the step only when it is told it
   * may: an ordinary conversation's fresh turn, or an answer leg whose every
   * resumed run is on record as ordinary. A resumed run nothing vouches for
   * may be a skill run whose rename and trash showed no card. */
  it.each([
    ["was told nothing", undefined],
    ["was told nothing about this", {}],
    ["was told no", { neverStepsAllowed: false }],
    ["was told something that is not yes", { neverStepsAllowed: "true" as unknown as boolean }],
  ] as Array<[string, Options]>)("a leg that is not a skill run's and %s holds it back, with no card", async (_label, opts) => {
    const onHeld = vi.fn();
    const { tools: wrapped, callTool } = wrap([DELETE, RENAME], { ...opts, onHeld });
    expect(wrapped[DELETE]!.requireApproval).toBe(false);
    const onUnapproved = vi.fn();
    const tools = approvedCallsOnly(wrapped as never, onUnapproved) as unknown as Record<string, Wrapped>;

    // Even for a call an answer names as approved.
    const approved = new Set(["call-1"]);
    const requestContext = new RequestContext();
    requestContext.set(APPROVED_CALLS_KEY, approved);
    const result = await tools[DELETE]!.execute(ARGS, { toolCallId: "call-1", requestContext });

    // In the words for this leg: it is not a skill run's, so the answer
    // does not say it is one.
    expect(result).toEqual(NOT_MATCHED);
    expect(callTool).not.toHaveBeenCalled();
    expect(onHeld.mock.calls).toEqual([[DELETE]]);
    expect([...approved]).toEqual(["call-1"]);
    expect(onUnapproved).not.toHaveBeenCalled();
    // Every other write on that leg asks and runs as it always did.
    expect(wrapped[RENAME]!.requireApproval).toBe(true);
    approve(requestContext, new Set(["call-2"]));
    expect(await tools[RENAME]!.execute({ file_id: "fake-file-id", name: "n" }, { toolCallId: "call-2", requestContext })).toBe(OK);
  });

  it("a skill run holds it back in a skill run's words, whatever it or the request is told the leg may do", async () => {
    for (const opts of [{ skillRun: true, own: OWN, neverStepsAllowed: true }, { skillRun: true, asksPerson: true, own: OWN, neverStepsAllowed: true }] as Options[]) {
      for (const said of [true, false, undefined]) {
        const onHeld = vi.fn();
        const { tools, callTool } = wrap([DELETE], { ...opts, onHeld });
        expect(tools[DELETE]!.requireApproval).toBe(false);
        const requestContext = new RequestContext();
        if (said !== undefined) requestContext.set(NEVER_STEPS_ALLOWED_KEY, said);
        const result = await tools[DELETE]!.execute(ARGS, { toolCallId: "call-1", requestContext });
        expect(result, String(said)).toEqual(NEVER_TAKEN);
        expect(JSON.stringify(result)).not.toContain(APPROVAL_NOT_MATCHED_MESSAGE);
        expect(callTool).not.toHaveBeenCalled();
        expect(onHeld.mock.calls).toEqual([[DELETE]]);
      }
      // And with no request context at all.
      const { tools, callTool } = wrap([DELETE], opts);
      expect(await tools[DELETE]!.execute(ARGS)).toEqual(NEVER_TAKEN);
      expect(callTool).not.toHaveBeenCalled();
    }
  });

  it("an ordinary conversation still asks about it, and runs it once approved, with nothing held", async () => {
    const onHeld = vi.fn();
    const { tools: wrapped, callTool } = wrap([DELETE], { neverStepsAllowed: true, onHeld });
    expect(wrapped[DELETE]!.requireApproval).toBe(true);
    const onUnapproved = vi.fn();
    const tools = approvedCallsOnly(wrapped as never, onUnapproved) as unknown as Record<string, Wrapped>;

    expect(await tools[DELETE]!.execute(ARGS, { toolCallId: "call-1", requestContext: new RequestContext() })).toEqual(UNAPPROVED);
    expect(callTool).not.toHaveBeenCalled();

    const requestContext = new RequestContext();
    approve(requestContext, new Set(["call-2"]));
    requestContext.set(NEVER_STEPS_ALLOWED_KEY, true);
    expect(await tools[DELETE]!.execute(ARGS, { toolCallId: "call-2", requestContext })).toBe(OK);
    expect(callTool.mock.calls).toEqual([[DELETE, ARGS]]);
    expect(onHeld).not.toHaveBeenCalled();
  });

  /* A call that waited for its card is run by the tool its own leg was
   * handed, on the request that answers it. What that request may do is its
   * own: the context the call is run with decides, not the leg that asked.
   * The person approved the card in an ordinary conversation, so the answer
   * is not a skill run's: it says the approval could not be matched, that
   * nothing was deleted, and that asking again works. */
  it.each([
    ["says no", false],
    ["says nothing", undefined],
    ["holds no value", null],
    ["says something that is not yes", "true"],
  ])("a call approved on a leg that may is held when the request that answers it %s", async (_label, said) => {
    const onHeld = vi.fn();
    const { tools: wrapped, callTool } = wrap([DELETE], { neverStepsAllowed: true, onHeld });
    expect(wrapped[DELETE]!.requireApproval).toBe(true);
    const onUnapproved = vi.fn();
    const tools = approvedCallsOnly(wrapped as never, onUnapproved) as unknown as Record<string, Wrapped>;

    const requestContext = new RequestContext();
    requestContext.set(APPROVED_CALLS_KEY, new Set(["call-1"]));
    if (said !== undefined) requestContext.set(NEVER_STEPS_ALLOWED_KEY, said);
    const result = await tools[DELETE]!.execute(ARGS, { toolCallId: "call-1", requestContext });

    expect(result).toEqual(NOT_MATCHED);
    expect(callTool).not.toHaveBeenCalled();
    // Not the skill run's sentence, which would send the person to where they are.
    const answer = JSON.stringify(result);
    expect(answer).not.toContain(NEVER_IN_SKILL_RUN_MESSAGE);
    expect(answer).not.toContain("skill run");
    // The answer and the event name no file.
    for (const value of Object.values(ARGS)) {
      expect(answer).not.toContain(value);
      expect(JSON.stringify(onHeld.mock.calls)).not.toContain(value);
    }
    // Told once, as a held call, and not as a call nobody approved.
    expect(onHeld.mock.calls).toEqual([[DELETE]]);
    expect(onUnapproved).not.toHaveBeenCalled();
  });

  it("a listener that throws on that leg does not throw into the call or let it through", async () => {
    const onHeld = vi.fn(() => {
      throw new Error("analytics is down");
    });
    const { tools, callTool } = wrap([DELETE], { neverStepsAllowed: true, onHeld });
    const requestContext = new RequestContext();
    requestContext.set(NEVER_STEPS_ALLOWED_KEY, false);
    expect(await tools[DELETE]!.execute(ARGS, { toolCallId: "call-1", requestContext })).toEqual(NOT_MATCHED);
    expect(onHeld).toHaveBeenCalledTimes(1);
    expect(callTool).not.toHaveBeenCalled();
  });
});

/* The raw Google call sends whatever method it is given. Four Drive methods
 * delete a file, a folder, or a whole shared drive for good, with no Trash
 * check and no name check, so a skill run never makes them either. Which
 * methods is a named list (`gws-run-held-methods.ts`), read with the call's
 * arguments by the same one function the delete tool is read by. */
describe("a skill run never deletes Drive items for good through the raw call", () => {
  const RAW = "gws-mcp__gws_run";
  const NEVER_TAKEN = {
    content: [{ type: "text", text: NEVER_IN_SKILL_RUN_MESSAGE }],
    isError: true,
    _meta: { [HELD_FOR_APPROVAL_META_KEY]: true },
  };
  const METHODS: Array<[string, Record<string, unknown>]> = [
    ["files.delete", { service: "drive", resource: "files", method: "delete", params: { fileId: "fake-file-id-0123456789" } }],
    ["files.emptyTrash", { service: "drive", resource: "files", method: "emptyTrash" }],
    ["drives.delete", { service: "drive", resource: "drives", method: "delete", params: { driveId: "fake-drive-id-0123456789" } }],
    ["teamdrives.delete", { service: "drive", resource: "teamdrives", method: "delete", params: { teamDriveId: "fake-drive-id-0123456789" } }],
  ];
  const READ_CALL = { service: "drive", resource: "files", method: "get", params: { fileId: "fake-file-id-0123456789" } };
  const OTHER_WRITE = { service: "drive", resource: "files", method: "update", params: { fileId: "fake-file-id-0123456789" }, json_body: { name: "n" } };

  type Mode = { tools: Record<string, Wrapped>; callTool: ReturnType<typeof vi.fn>; onHeld: ReturnType<typeof vi.fn>; asks: boolean };
  const MODES: Array<[string, () => Mode]> = [
    [
      "nobody is watching",
      () => {
        const onHeld = vi.fn();
        return { ...wrap([RAW], { skillRun: true, own: OWN, onHeld }), onHeld, asks: false };
      },
    ],
    [
      "a person is watching and the approval card is off",
      () => {
        const onHeld = vi.fn();
        return { ...wrap([RAW], { skillRun: true, asksPerson: false, own: OWN, onHeld }), onHeld, asks: false };
      },
    ],
    [
      "a person is watching and the approval card is on",
      () => {
        const onHeld = vi.fn();
        return { ...wrapAsking([RAW], { onHeld }), onHeld, asks: true };
      },
    ],
  ];

  /** Whether the tool would ask about this call: its own question, as the runtime puts it. */
  const asksAbout = async (tool: Wrapped, input: unknown) =>
    typeof tool.requireApproval === "function" ? Boolean(await (tool.requireApproval as (i: unknown) => unknown)(input)) : tool.requireApproval !== false;

  describe.each(METHODS)("drive %s", (_key, args) => {
    it.each(MODES)("when %s: held back, never dispatched, no card, one held event", async (_label, build) => {
      const { tools, callTool, onHeld } = build();
      expect(await asksAbout(tools[RAW]!, args)).toBe(false);

      const result = await tools[RAW]!.execute(args, recording().ctx);

      expect(result).toEqual(NEVER_TAKEN);
      expect(callTool).not.toHaveBeenCalled();
      expect(onHeld.mock.calls).toEqual([[RAW]]);
      // The answer and the event carry nothing of the call.
      for (const value of Object.values((args.params ?? {}) as Record<string, string>)) {
        expect(JSON.stringify(result)).not.toContain(value);
        expect(JSON.stringify(onHeld.mock.calls)).not.toContain(value);
      }
    });

    it.each(MODES)("when %s: an approval posted for that call does not let it through", async (_label, build) => {
      const { tools, callTool } = build();
      const approved = new Set(["call-1"]);
      const requestContext = new RequestContext();
      requestContext.set(APPROVED_CALLS_KEY, approved);
      expect(await tools[RAW]!.execute(args, { toolCallId: "call-1", requestContext })).toEqual(NEVER_TAKEN);
      expect(callTool).not.toHaveBeenCalled();
      expect([...approved]).toEqual(["call-1"]);
    });

    it("written another way, it is held all the same", async () => {
      const { tools, callTool } = wrapAsking([RAW]);
      const loud = { ...args, service: " Drive/V3 ", resource: String(args.resource).toUpperCase(), method: ` ${String(args.method).toUpperCase()} ` };
      expect(await asksAbout(tools[RAW]!, loud)).toBe(false);
      expect(await tools[RAW]!.execute(loud)).toEqual(NEVER_TAKEN);
      expect(callTool).not.toHaveBeenCalled();
    });

    it("an ordinary conversation still asks about it, and runs it once approved", async () => {
      const { tools: wrapped, callTool } = wrap([RAW], { neverStepsAllowed: true });
      expect(wrapped[RAW]!.requireApproval).toBe(true);
      const tools = approvedCallsOnly(wrapped as never, vi.fn()) as unknown as Record<string, Wrapped>;
      const requestContext = new RequestContext();
      requestContext.set(NEVER_STEPS_ALLOWED_KEY, true);
      expect(await tools[RAW]!.execute(args, { toolCallId: "call-1", requestContext })).toEqual(UNAPPROVED);
      approve(requestContext, new Set(["call-2"]));
      expect(await tools[RAW]!.execute(args, { toolCallId: "call-2", requestContext })).toBe(OK);
      expect(callTool.mock.calls).toEqual([[RAW, args]]);
    });

    it("a resumed run that is not known to be ordinary holds it, even approved, and says the approval could not be matched", async () => {
      const onHeld = vi.fn();
      const { tools: wrapped, callTool } = wrap([RAW], { neverStepsAllowed: true, onHeld });
      const onUnapproved = vi.fn();
      const tools = approvedCallsOnly(wrapped as never, onUnapproved) as unknown as Record<string, Wrapped>;
      const requestContext = new RequestContext();
      requestContext.set(APPROVED_CALLS_KEY, new Set(["call-1"]));
      requestContext.set(NEVER_STEPS_ALLOWED_KEY, false);

      const result = await tools[RAW]!.execute(args, { toolCallId: "call-1", requestContext });

      expect(result).toEqual(NOT_MATCHED);
      expect(callTool).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain("skill run");
      // The answer and the event carry nothing of the call.
      for (const value of Object.values((args.params ?? {}) as Record<string, string>)) {
        expect(JSON.stringify(result)).not.toContain(value);
        expect(JSON.stringify(onHeld.mock.calls)).not.toContain(value);
      }
      expect(onHeld.mock.calls).toEqual([[RAW]]);
      expect(onUnapproved).not.toHaveBeenCalled();
    });

    it("the same call on that leg with a method that is not held runs, with nothing held", async () => {
      const onHeld = vi.fn();
      const { tools: wrapped, callTool } = wrap([RAW], { neverStepsAllowed: true, onHeld });
      const tools = approvedCallsOnly(wrapped as never, vi.fn()) as unknown as Record<string, Wrapped>;
      const requestContext = new RequestContext();
      approve(requestContext, new Set(["call-1"]));
      requestContext.set(NEVER_STEPS_ALLOWED_KEY, false);
      expect(await tools[RAW]!.execute(OTHER_WRITE, { toolCallId: "call-1", requestContext })).toBe(OK);
      expect(callTool.mock.calls).toEqual([[RAW, OTHER_WRITE]]);
      expect(onHeld).not.toHaveBeenCalled();
    });
  });

  describe.each(MODES)("every other raw call is as it was, when %s", (_label, build) => {
    it("a read runs with no card and nobody told", async () => {
      const { tools, callTool, onHeld } = build();
      expect(await asksAbout(tools[RAW]!, READ_CALL)).toBe(false);
      expect(await tools[RAW]!.execute(READ_CALL)).toBe(OK);
      expect(callTool.mock.calls).toEqual([[RAW, READ_CALL]]);
      expect(onHeld).not.toHaveBeenCalled();
    });

    it("another write needs a person: asked about with the card on, held in the words for a send without it", async () => {
      const { tools, callTool, asks } = build();
      expect(await asksAbout(tools[RAW]!, OTHER_WRITE)).toBe(asks);
      if (asks) {
        // Held to an answer, and run once it has one.
        expect(await tools[RAW]!.execute(OTHER_WRITE, { toolCallId: "call-1", requestContext: new RequestContext() })).toEqual(UNAPPROVED);
        const requestContext = new RequestContext();
        approve(requestContext, new Set(["call-2"]));
        expect(await tools[RAW]!.execute(OTHER_WRITE, { toolCallId: "call-2", requestContext })).toBe(OK);
        expect(callTool.mock.calls).toEqual([[RAW, OTHER_WRITE]]);
      } else {
        expect(await tools[RAW]!.execute(OTHER_WRITE)).toEqual(heldForApprovalResult());
        expect(callTool).not.toHaveBeenCalled();
      }
    });
  });
});
