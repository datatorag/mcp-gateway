/**
 * A tool that asks for approval is dispatched only for a call the user
 * approved in this request.
 *
 * The runtime asks, through `requireApproval`. This is the second half: the
 * tool set the model is handed holds each such call against the approvals
 * the chat route verified and put on the request context. A gated call that
 * was not approved in this request is refused, whatever the runtime decided.
 *
 * And a gated call is dispatched at most once: the tool gate keeps a record
 * of the calls it has dispatched and refuses one it has dispatched before.
 *
 * Judged where the write gate is judged: at the `callTool` the wrapper was
 * given. If a name is in its calls, the call left the agent layer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RequestContext } from "@mastra/core/request-context";
import { Agent, type ToolsInput } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { InMemoryStore } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";
import { handleChatStream } from "@mastra/ai-sdk";
import { MockLanguageModelV3 } from "ai/test";
import { APPROVAL_NOT_MATCHED_MESSAGE } from "@/gateway/held-for-approval";
import {
  MAX_DISPATCHED_CALLS, MAX_DISPATCHED_PER_USER, RUN_REGISTRY_TTL_MS, dispatchOnce, resetRunRegistry,
} from "@/gateway/playground/run-registry";
import {
  ALREADY_DISPATCHED_CALL_MESSAGE, APPROVED_CALL_RUNS_KEY, APPROVED_CALLS_KEY, DECLINED_CALLS_KEY, NEVER_STEPS_ALLOWED_KEY, UNAPPROVED_CALL_MESSAGE,
  USER_ID_CONTEXT_KEY, approvedCallsOnly, wrapMcpTools,
} from "./client";

const USER = "user-1";
const RUN = "run-1";
const WRITE = "gws-mcp__docs_create";
const UNKNOWN = "gws-mcp__totally_new_tool";
const READ = "gws-mcp__docs_get";
// One name that both describes and changes: its approval is decided per call.
const PER_CALL = "posthog__exec";
const OK = { content: [{ type: "text", text: "ok" }] };
const REFUSAL = { content: [{ type: "text", text: UNAPPROVED_CALL_MESSAGE }], isError: true };
/** What a call the gate has dispatched before is answered with. */
const ALREADY_RAN = { content: [{ type: "text", text: ALREADY_DISPATCHED_CALL_MESSAGE }], isError: true };
/** The rule a refusal is told under: this request holds no approval for the
 * call, or the gate dispatched the call before. */
const NO_APPROVAL = "not_approved";
const DISPATCHED_BEFORE = "already_dispatched";

type Guarded = {
  requireApproval: unknown;
  description?: string;
  providerOptions?: unknown;
  execute: (input: unknown, ctx?: unknown) => Promise<unknown>;
};

function build(names: string[] = [READ, WRITE, UNKNOWN, PER_CALL], opts?: Parameters<typeof wrapMcpTools>[2]) {
  const callTool = vi.fn(async (_name: string, _args: Record<string, unknown>) => OK);
  const onRefused = vi.fn();
  const wrapped = wrapMcpTools(
    names.map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })),
    callTool,
    opts
  );
  const tools = approvedCallsOnly(wrapped, onRefused) as unknown as Record<string, Guarded>;
  return { tools, wrapped: wrapped as unknown as Record<string, Guarded>, callTool, onRefused };
}

/** The context of one request, as the chat route builds it: the user it
 * runs as and the approvals it holds (none when left out). A set of call
 * ids is given the way the route gives one, with the run each call was
 * approved under beside it. */
function request(approved?: unknown, run: string = RUN, user: string = USER) {
  const requestContext = new RequestContext();
  requestContext.set(USER_ID_CONTEXT_KEY, user);
  if (approved !== undefined) requestContext.set(APPROVED_CALLS_KEY, approved);
  if (approved instanceof Set) {
    requestContext.set(APPROVED_CALL_RUNS_KEY, new Map([...approved].map((id) => [id, new Set([run])])));
  }
  return requestContext;
}

/** The context of one tool call, as the runtime hands it to `execute`, on
 * such a request. */
function call(toolCallId: string | null, approved?: unknown, run: string = RUN, user: string = USER) {
  return { ...(toolCallId === null ? {} : { toolCallId }), requestContext: request(approved, run, user) };
}

// The record of dispatched calls is the process's: each test starts from none.
beforeEach(() => resetRunRegistry());

describe("a fresh turn approves nothing", () => {
  it("a gated call that was not approved in this request is refused, whatever the runtime decided", async () => {
    const { tools, callTool, onRefused } = build();

    expect(await tools[WRITE]!.execute({ title: "draft" }, call("call-1"))).toEqual(REFUSAL);
    expect(await tools[UNKNOWN]!.execute({}, call("call-2"))).toEqual(REFUSAL);

    expect(callTool).not.toHaveBeenCalled();
    // Each refusal is told, with the tool's listed name, the rule that
    // refused it, and nothing else.
    expect(onRefused.mock.calls).toEqual([[WRITE, NO_APPROVAL], [UNKNOWN, NO_APPROVAL]]);
  });

  it("a read runs, with no approval and nobody told", async () => {
    const { tools, callTool, onRefused } = build();
    const args = { title: "hello" };

    expect(await tools[READ]!.execute(args, call("call-1"))).toBe(OK);
    expect(await tools[READ]!.execute(args)).toBe(OK);

    expect(callTool.mock.calls).toEqual([[READ, args], [READ, args]]);
    expect(onRefused).not.toHaveBeenCalled();
  });

  it("a tool decided per call is refused only when its own rule says the call needs approval", async () => {
    const { tools, callTool, onRefused } = build();
    const describes = { command: "info project-get" };
    const changes = { command: "call project-get {}" };

    expect(await tools[PER_CALL]!.execute(describes, call("call-1"))).toBe(OK);
    expect(await tools[PER_CALL]!.execute(changes, call("call-2"))).toEqual(REFUSAL);
    // Arguments the rule cannot read as harmless need approval too.
    expect(await tools[PER_CALL]!.execute(undefined, call("call-3"))).toEqual(REFUSAL);
    expect(await tools[PER_CALL]!.execute("info project-get", call("call-4"))).toEqual(REFUSAL);

    expect(callTool.mock.calls).toEqual([[PER_CALL, describes]]);
    expect(onRefused.mock.calls).toEqual([[PER_CALL, NO_APPROVAL], [PER_CALL, NO_APPROVAL], [PER_CALL, NO_APPROVAL]]);
  });

  it("the refusal carries nothing of the call", async () => {
    const { tools } = build();
    const args = { title: "Quarterly numbers", body: "for-your-eyes-only" };
    const text = JSON.stringify(await tools[WRITE]!.execute(args, call("call-1")));
    for (const value of Object.values(args)) expect(text).not.toContain(value);
  });
});

describe("a call the user approved in this request", () => {
  it("runs once, with exactly its arguments", async () => {
    const { tools, callTool, onRefused } = build();
    const args = { title: "draft" };

    expect(await tools[WRITE]!.execute(args, call("call-1", new Set(["call-1"])))).toBe(OK);

    expect(callTool.mock.calls).toEqual([[WRITE, args]]);
    expect(callTool.mock.calls[0]![1]).toBe(args);
    expect(onRefused).not.toHaveBeenCalled();
  });

  it("runs for a per-call tool whose call needs approval", async () => {
    const { tools, callTool } = build();
    const changes = { command: "call project-get {}" };
    expect(await tools[PER_CALL]!.execute(changes, call("call-1", new Set(["call-1"])))).toBe(OK);
    expect(callTool.mock.calls).toEqual([[PER_CALL, changes]]);
  });

  it("is read from the context of a tool the runtime calls as its own kind, too", async () => {
    const { tools, callTool } = build();
    const requestContext = request(new Set(["call-1"]));
    expect(await tools[WRITE]!.execute({}, { agent: { toolCallId: "call-1" }, requestContext })).toBe(OK);
    expect(await tools[WRITE]!.execute({}, { agent: { toolCallId: "call-2" }, requestContext })).toEqual(REFUSAL);
    expect(callTool).toHaveBeenCalledTimes(1);
  });
});

describe("what approves nothing", () => {
  const NOT_APPROVED: Array<[string, unknown]> = [
    ["no context at all", undefined],
    ["a request with no approvals on it", call("call-1")],
    ["a request that approved nothing", call("call-1", new Set())],
    ["an approval for another call", call("call-1", new Set(["call-2"]))],
    ["a call with no id", call(null, new Set(["call-1", "", "undefined"]))],
    ["a call whose id is empty", call("", new Set([""]))],
    ["approvals that are a list", call("call-1", ["call-1"])],
    ["approvals that are only a yes", call("call-1", true)],
    ["approvals that are an object naming the call", call("call-1", { "call-1": true })],
  ];
  for (const [label, ctx] of NOT_APPROVED) {
    it(label, async () => {
      const { tools, callTool, onRefused } = build();
      expect(await tools[WRITE]!.execute({ title: "draft" }, ctx)).toEqual(REFUSAL);
      expect(callTool).not.toHaveBeenCalled();
      expect(onRefused.mock.calls).toEqual([[WRITE, NO_APPROVAL]]);
    });
  }

  it("an approval is for one call: the next call of the same tool is refused", async () => {
    const { tools, callTool } = build();
    const requestContext = request(new Set(["call-1"]));
    expect(await tools[WRITE]!.execute({ title: "a" }, { toolCallId: "call-1", requestContext })).toBe(OK);
    expect(await tools[WRITE]!.execute({ title: "b" }, { toolCallId: "call-2", requestContext })).toEqual(REFUSAL);
    expect(callTool.mock.calls).toEqual([[WRITE, { title: "a" }]]);
  });
});

describe("one approval dispatches one call", () => {
  it("is used up by the call it dispatches: the same id a second time is refused", async () => {
    const { tools, callTool, onRefused } = build();
    const approved = new Set(["call-1", "call-2"]);
    const requestContext = request(approved);
    const ctx = { toolCallId: "call-1", requestContext };

    expect(await tools[WRITE]!.execute({ title: "a" }, ctx)).toBe(OK);
    expect(approved).toEqual(new Set(["call-2"]));

    expect(await tools[WRITE]!.execute({ title: "a" }, ctx)).toEqual(REFUSAL);
    // Not on another tool either.
    expect(await tools[UNKNOWN]!.execute({}, ctx)).toEqual(REFUSAL);
    expect(callTool.mock.calls).toEqual([[WRITE, { title: "a" }]]);
    expect(onRefused.mock.calls).toEqual([[WRITE, NO_APPROVAL], [UNKNOWN, NO_APPROVAL]]);
    // The other approval is still there for its own call.
    expect(await tools[WRITE]!.execute({ title: "b" }, { toolCallId: "call-2", requestContext })).toBe(OK);
    expect(approved.size).toBe(0);
  });

  it("is used up even when the tool then fails", async () => {
    const callTool = vi.fn(async () => {
      throw new Error("upstream failed");
    });
    const tools = approvedCallsOnly(
      wrapMcpTools([{ name: WRITE, inputSchema: { type: "object", properties: {} } }], callTool),
      vi.fn()
    ) as unknown as Record<string, Guarded>;
    const ctx = call("call-1", new Set(["call-1"]));

    await expect(tools[WRITE]!.execute({}, ctx)).rejects.toThrow("upstream failed");
    expect(await tools[WRITE]!.execute({}, ctx)).toEqual(REFUSAL);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("is left alone by a call that needs none, and by a call that is refused", async () => {
    const { tools } = build();
    const approved = new Set(["call-1"]);
    const requestContext = request(approved);

    // A read, and a per-call tool's harmless call, under the approved id.
    expect(await tools[READ]!.execute({}, { toolCallId: "call-1", requestContext })).toBe(OK);
    expect(await tools[PER_CALL]!.execute({ command: "info project-get" }, { toolCallId: "call-1", requestContext })).toBe(OK);
    // A gated call under another id.
    expect(await tools[WRITE]!.execute({}, { toolCallId: "call-2", requestContext })).toEqual(REFUSAL);

    expect(approved).toEqual(new Set(["call-1"]));
    expect(await tools[WRITE]!.execute({}, { toolCallId: "call-1", requestContext })).toBe(OK);
  });
});

describe("which tools are held", () => {
  /** One tool with the given approval flag, as some other builder might hand it over. */
  function toolWith(requireApproval: unknown, withExecute = true) {
    const execute = vi.fn(async () => OK);
    const onRefused = vi.fn();
    const tool = { description: "", requireApproval, ...(withExecute ? { execute } : {}) };
    const tools = approvedCallsOnly({ thing: tool } as unknown as ToolsInput, onRefused) as unknown as Record<string, Guarded>;
    return { tools, tool, execute, onRefused };
  }

  it("only a flag of false, or no flag, asks for nothing: such a tool is handed back as it is", async () => {
    for (const flag of [false, undefined]) {
      const { tools, tool, execute } = toolWith(flag);
      expect(tools.thing).toBe(tool);
      expect(await tools.thing!.execute({}, call("call-1"))).toBe(OK);
      expect(execute).toHaveBeenCalledTimes(1);
    }
  });

  it("any other flag that is not a function means every call needs approval", async () => {
    for (const flag of [true, "always", "false", 1, 0, "", null, {}, []]) {
      const { tools, execute, onRefused } = toolWith(flag);
      expect(await tools.thing!.execute({}, call("call-1")), String(flag)).toEqual(REFUSAL);
      expect(execute, String(flag)).not.toHaveBeenCalled();
      expect(onRefused.mock.calls, String(flag)).toEqual([["thing", NO_APPROVAL]]);
      // And with the user's approval it runs. Each flag's call is a call of
      // its own run.
      expect(await tools.thing!.execute({}, call("call-1", new Set(["call-1"]), `run-${JSON.stringify(flag)}`)), String(flag)).toBe(OK);
      // The flag the runtime reads is not changed.
      expect(tools.thing!.requireApproval).toBe(flag);
    }
  });

  it("a tool with nothing to run is handed back as it is", () => {
    const { tools, tool } = toolWith(true, false);
    expect(tools.thing).toBe(tool);
  });
});

describe("a per-call rule that answers later", () => {
  function asyncRule(answer: () => Promise<unknown>) {
    const execute = vi.fn(async () => OK);
    const onRefused = vi.fn();
    const tools = approvedCallsOnly(
      { later: { description: "", requireApproval: answer, execute } } as unknown as ToolsInput,
      onRefused
    ) as unknown as Record<string, Guarded>;
    return { tools, execute, onRefused };
  }

  it("is waited for: a no runs the call, a yes holds it", async () => {
    const no = asyncRule(async () => false);
    expect(await no.tools.later!.execute({}, call("call-1"))).toBe(OK);
    expect(no.onRefused).not.toHaveBeenCalled();

    const yes = asyncRule(async () => true);
    expect(await yes.tools.later!.execute({}, call("call-1"))).toEqual(REFUSAL);
    expect(yes.execute).not.toHaveBeenCalled();
    expect(await yes.tools.later!.execute({}, call("call-1", new Set(["call-1"])))).toBe(OK);
  });

  it("is given the arguments the call was dispatched with", async () => {
    const seen: unknown[] = [];
    const rule = vi.fn(async (input: unknown) => {
      seen.push(input);
      return false;
    });
    const held = approvedCallsOnly(
      { later: { description: "", requireApproval: rule, execute: async () => OK } } as unknown as ToolsInput,
      vi.fn()
    ) as unknown as Record<string, Guarded>;
    const args = { command: "info" };
    await held.later!.execute(args, call("call-1"));
    expect(seen).toEqual([args]);
    expect(seen[0]).toBe(args);
  });

  it("a rule that rejects is read as a call that needs approval, and its rejection goes nowhere else", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const { tools, execute, onRefused } = asyncRule(async () => {
        throw new Error("cannot read");
      });
      expect(await tools.later!.execute({}, call("call-1"))).toEqual(REFUSAL);
      expect(execute).not.toHaveBeenCalled();
      expect(onRefused.mock.calls).toEqual([["later", NO_APPROVAL]]);
      // Give a stray rejection its turn to be reported.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

describe("the refusal is always told, and telling never changes it", () => {
  it("a listener that throws does not throw into the call or let it through", async () => {
    const callTool = vi.fn(async () => OK);
    const onRefused = vi.fn(() => {
      throw new Error("analytics down");
    });
    const tools = approvedCallsOnly(
      wrapMcpTools([{ name: WRITE, inputSchema: { type: "object", properties: {} } }], callTool),
      onRefused
    ) as unknown as Record<string, Guarded>;

    expect(await tools[WRITE]!.execute({ title: "draft" }, call("call-1"))).toEqual(REFUSAL);
    expect(onRefused.mock.calls).toEqual([[WRITE, NO_APPROVAL]]);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("a listener that throws changes nothing for a call the gate dispatched before, either", async () => {
    const callTool = vi.fn(async () => OK);
    const onRefused = vi.fn(() => {
      throw new Error("analytics down");
    });
    const tools = approvedCallsOnly(
      wrapMcpTools([{ name: WRITE, inputSchema: { type: "object", properties: {} } }], callTool),
      onRefused
    ) as unknown as Record<string, Guarded>;

    expect(await tools[WRITE]!.execute({ title: "draft" }, call("call-1", new Set(["call-1"])))).toBe(OK);
    expect(await tools[WRITE]!.execute({ title: "draft" }, call("call-1", new Set(["call-1"])))).toEqual(ALREADY_RAN);
    expect(onRefused.mock.calls).toEqual([[WRITE, DISPATCHED_BEFORE]]);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("a per-call rule that throws is read as a call that needs approval", async () => {
    const execute = vi.fn(async () => OK);
    const onRefused = vi.fn();
    const tools = approvedCallsOnly(
      {
        broken: {
          description: "",
          requireApproval: () => {
            throw new Error("cannot read");
          },
          execute,
        },
      } as unknown as ToolsInput,
      onRefused
    ) as unknown as Record<string, Guarded>;

    expect(await tools.broken!.execute({}, call("call-1"))).toEqual(REFUSAL);
    expect(execute).not.toHaveBeenCalled();
    expect(await tools.broken!.execute({}, call("call-1", new Set(["call-1"])))).toBe(OK);
  });
});

/* A call the user said no to in this request is never dispatched. A tool
 * decided per call is asked again when a run resumes, and its answer can
 * have changed since the card was shown; the user's no has not. */
describe("a call the user declined in this request", () => {
  /** The context of a call on a request that carries the given answers. */
  function answeredCall(toolCallId: string, answers: { approved?: unknown; declined?: unknown }) {
    const requestContext = request(answers.approved);
    if (answers.declined !== undefined) requestContext.set(DECLINED_CALLS_KEY, answers.declined);
    return { toolCallId, requestContext };
  }

  /** A tool decided per call, whose rule answers whatever it is set to. */
  function perCall() {
    const rule = vi.fn((_input: unknown): boolean => true);
    const execute = vi.fn(async () => OK);
    const onRefused = vi.fn();
    const tools = approvedCallsOnly(
      { changing: { description: "", requireApproval: rule, execute } } as unknown as ToolsInput,
      onRefused
    ) as unknown as Record<string, Guarded>;
    return { tools, rule, execute, onRefused };
  }

  it("is refused even when its own rule now says the call needs no approval", async () => {
    const { tools, rule, execute, onRefused } = perCall();
    // The rule asked for approval when the card was shown, and no longer does.
    rule.mockReturnValue(false);
    const declined = new Set(["call-1"]);

    expect(await tools.changing!.execute({}, answeredCall("call-1", { approved: new Set(), declined }))).toEqual(REFUSAL);
    expect(execute).not.toHaveBeenCalled();
    expect(onRefused.mock.calls).toEqual([["changing", NO_APPROVAL]]);
    // The no stands for every later look at that call in the request.
    expect(await tools.changing!.execute({}, answeredCall("call-1", { declined }))).toEqual(REFUSAL);
    expect(execute).not.toHaveBeenCalled();

    // Another call of the same tool, which nobody declined, runs on the rule.
    expect(await tools.changing!.execute({}, answeredCall("call-2", { declined }))).toBe(OK);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("is refused for a tool that always asks, and a no beats a yes for the same call", async () => {
    const { tools, callTool, onRefused } = build();
    const both = answeredCall("call-1", { approved: new Set(["call-1"]), declined: new Set(["call-1"]) });

    expect(await tools[WRITE]!.execute({ title: "draft" }, both)).toEqual(REFUSAL);
    expect(await tools[PER_CALL]!.execute({ command: "info project-get" }, both)).toEqual(REFUSAL);

    expect(callTool).not.toHaveBeenCalled();
    expect(onRefused.mock.calls).toEqual([[WRITE, NO_APPROVAL], [PER_CALL, NO_APPROVAL]]);
  });

  it("is read from the context of a tool the runtime calls as its own kind, too", async () => {
    const { tools, execute, rule } = perCall();
    rule.mockReturnValue(false);
    const requestContext = new RequestContext();
    requestContext.set(DECLINED_CALLS_KEY, new Set(["call-1"]));
    expect(await tools.changing!.execute({}, { agent: { toolCallId: "call-1" }, requestContext })).toEqual(REFUSAL);
    expect(execute).not.toHaveBeenCalled();
  });

  it("only a set of call ids declines anything", async () => {
    for (const declined of [["call-1"], true, { "call-1": true }, "call-1", new Set(["call-2"]), new Set()]) {
      const { tools, execute, rule } = perCall();
      rule.mockReturnValue(false);
      expect(await tools.changing!.execute({}, answeredCall("call-1", { declined })), JSON.stringify(declined)).toBe(OK);
      expect(execute).toHaveBeenCalledTimes(1);
    }
  });

  it("does not reach a tool that asks for nothing: nobody was ever asked about its calls", async () => {
    const { tools, callTool } = build();
    expect(await tools[READ]!.execute({}, answeredCall("call-1", { declined: new Set(["call-1"]) }))).toBe(OK);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  /* The same under the agent runtime, with a scripted model: a tool whose
   * rule asks when the card is shown and no longer asks when the run is
   * resumed with the user's no. */
  describe("under the runtime", () => {
    const CALL_ID = "call-1";
    const OPENING = [{ id: "u1", role: "user", parts: [{ type: "text", text: "go" }] }];

    function setup() {
      let step = 0;
      const model = new MockLanguageModelV3({
        doStream: async () => {
          step += 1;
          const parts: unknown[] = [{ type: "stream-start", warnings: [] }];
          if (step === 1) {
            parts.push({ type: "tool-call", toolCallId: CALL_ID, toolName: "changing", input: JSON.stringify({ title: "draft" }) });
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
      const rule = { asks: true };
      const execute = vi.fn(async () => OK);
      const onRefused = vi.fn();
      const tools = approvedCallsOnly(
        {
          changing: {
            description: "",
            inputSchema: { type: "object", properties: { title: { type: "string" } } },
            requireApproval: () => rule.asks,
            execute,
          },
        } as unknown as ToolsInput,
        onRefused
      );
      const storage = new InMemoryStore();
      const agent = new Agent({
        id: "changing",
        name: "changing",
        instructions: "test",
        model: () => model as never,
        tools: () => tools as never,
        memory: new Memory({ storage, options: { lastMessages: 5 } }),
      });
      const mastra = new Mastra({ storage, agents: { changing: agent }, logger: false });
      return { mastra, rule, execute, onRefused };
    }

    async function leg(mastra: Mastra, messages: unknown[], requestContext: RequestContext, runId?: string) {
      const stream = await handleChatStream({
        mastra,
        agentId: "changing",
        version: "v6",
        params: { messages, memory: { thread: "thread-1", resource: "user-1" }, requestContext, ...(runId ? { runId } : {}) } as never,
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

    /** The card is shown, the rule stops asking, and the user answers. */
    async function answerAfterTheRuleChanged(approved: boolean) {
      const { mastra, rule, execute, onRefused } = setup();
      const first = await leg(mastra, OPENING, new RequestContext(), "run-1");
      const asked = first.find((c) => c.type === "tool-approval-request");
      expect(asked).toMatchObject({ approvalId: `run-1::${CALL_ID}`, toolCallId: CALL_ID });
      expect(execute).not.toHaveBeenCalled();

      rule.asks = false;
      // The answer leg, as the route builds it: both sets on the context.
      const requestContext = request(new Set(approved ? [CALL_ID] : []), "run-1");
      requestContext.set(DECLINED_CALLS_KEY, new Set(approved ? [] : [CALL_ID]));
      const messages = [
        ...OPENING,
        {
          id: "a1",
          role: "assistant",
          parts: [
            { type: "tool-changing", toolCallId: CALL_ID, state: "approval-responded", input: { title: "draft" }, approval: { id: asked!.approvalId, approved } },
          ],
        },
      ];
      const chunks = await leg(mastra, messages, requestContext);
      return { chunks, execute, onRefused };
    }

    it("the user's no holds: the tool is not run, though its rule would now let the call through", async () => {
      const { chunks, execute, onRefused } = await answerAfterTheRuleChanged(false);

      expect(execute).not.toHaveBeenCalled();
      // The runtime dispatched the call, and the tool answered with the refusal.
      const output = chunks.find((c) => c.type === "tool-output-available") as { output?: unknown } | undefined;
      expect(output?.output).toEqual(REFUSAL);
      expect(onRefused.mock.calls).toEqual([["changing", NO_APPROVAL]]);
    });

    it("the user's yes runs it once", async () => {
      const { execute, onRefused } = await answerAfterTheRuleChanged(true);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(onRefused).not.toHaveBeenCalled();
    });
  });
});

/* A gated call is dispatched at most once. The gate keeps a record of the
 * calls it has dispatched, each one the run it belongs to and its id, and
 * refuses a call it has dispatched before, whatever a later request
 * approves. */
describe("a gated call is dispatched at most once", () => {
  /** A context that approves `call-1`, built a key at a time. */
  function approving(user: unknown, runs: unknown) {
    const requestContext = new RequestContext();
    requestContext.set(APPROVED_CALLS_KEY, new Set(["call-1"]));
    if (user !== undefined) requestContext.set(USER_ID_CONTEXT_KEY, user);
    if (runs !== undefined) requestContext.set(APPROVED_CALL_RUNS_KEY, runs);
    return { toolCallId: "call-1", requestContext };
  }

  it("approved again by a later request, the same call of the same run is refused: the tool is not called, and the refusal is told", async () => {
    const { tools, callTool, onRefused } = build();
    expect(await tools[WRITE]!.execute({ title: "a" }, call("call-1", new Set(["call-1"])))).toBe(OK);

    // A later request, with an approval of its own for the same call. The
    // refusal says the call was already run.
    expect(await tools[WRITE]!.execute({ title: "a" }, call("call-1", new Set(["call-1"])))).toEqual(ALREADY_RAN);
    // Under no other tool either, and not for a tool decided per call.
    expect(await tools[UNKNOWN]!.execute({}, call("call-1", new Set(["call-1"])))).toEqual(ALREADY_RAN);
    expect(await tools[PER_CALL]!.execute({ command: "call project-get {}" }, call("call-1", new Set(["call-1"])))).toEqual(ALREADY_RAN);
    // The record is the gate's, not one tool set's: a later request is
    // handed a set of its own.
    const later = build();
    expect(await later.tools[WRITE]!.execute({ title: "a" }, call("call-1", new Set(["call-1"])))).toEqual(ALREADY_RAN);

    expect(callTool.mock.calls).toEqual([[WRITE, { title: "a" }]]);
    expect(onRefused.mock.calls).toEqual([[WRITE, DISPATCHED_BEFORE], [UNKNOWN, DISPATCHED_BEFORE], [PER_CALL, DISPATCHED_BEFORE]]);
    expect(later.callTool).not.toHaveBeenCalled();
    expect(later.onRefused.mock.calls).toEqual([[WRITE, DISPATCHED_BEFORE]]);
  });

  it("another call of the same run, and the same call id under another run, are each dispatched", async () => {
    const { tools, callTool, onRefused } = build();

    expect(await tools[WRITE]!.execute({ title: "a" }, call("call-1", new Set(["call-1"]), "run-1"))).toBe(OK);
    expect(await tools[WRITE]!.execute({ title: "b" }, call("call-2", new Set(["call-2"]), "run-1"))).toBe(OK);
    expect(await tools[WRITE]!.execute({ title: "c" }, call("call-1", new Set(["call-1"]), "run-2"))).toBe(OK);

    expect(callTool.mock.calls).toEqual([[WRITE, { title: "a" }], [WRITE, { title: "b" }], [WRITE, { title: "c" }]]);
    expect(onRefused).not.toHaveBeenCalled();
  });

  it("a call is on record from the moment it is dispatched, before its tool has answered", async () => {
    let finish!: () => void;
    const running = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const callTool = vi.fn(async () => {
      await running;
      return OK;
    });
    const tools = approvedCallsOnly(
      wrapMcpTools([{ name: WRITE, inputSchema: { type: "object", properties: {} } }], callTool),
      vi.fn()
    ) as unknown as Record<string, Guarded>;

    const first = tools[WRITE]!.execute({}, call("call-1", new Set(["call-1"])));
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledTimes(1));
    try {
      expect(await tools[WRITE]!.execute({}, call("call-1", new Set(["call-1"])))).toEqual(ALREADY_RAN);
    } finally {
      finish();
    }
    expect(await first).toBe(OK);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("a call whose tool then fails was dispatched all the same", async () => {
    const callTool = vi.fn(async () => {
      throw new Error("upstream failed");
    });
    const tools = approvedCallsOnly(
      wrapMcpTools([{ name: WRITE, inputSchema: { type: "object", properties: {} } }], callTool),
      vi.fn()
    ) as unknown as Record<string, Guarded>;

    await expect(tools[WRITE]!.execute({}, call("call-1", new Set(["call-1"])))).rejects.toThrow("upstream failed");
    expect(await tools[WRITE]!.execute({}, call("call-1", new Set(["call-1"])))).toEqual(ALREADY_RAN);
    expect(callTool).toHaveBeenCalledTimes(1);
    // The sentence holds for a call whatever its result was: it says the
    // call was attempted, and says nothing of how it ended.
    expect(ALREADY_DISPATCHED_CALL_MESSAGE).toContain("already attempted");
    expect(ALREADY_DISPATCHED_CALL_MESSAGE).not.toMatch(/\b(done|succeeded|completed|changed)\b/i);
  });

  describe("what a refused call is told", () => {
    it("a call the gate has dispatched before is told it was already run and attempted, in one fixed sentence, as a failed call", async () => {
      const { tools, callTool, onRefused } = build();
      expect(await tools[WRITE]!.execute({ title: "a" }, call("call-1", new Set(["call-1"])))).toBe(OK);

      const again = await tools[WRITE]!.execute({ title: "a" }, call("call-1", new Set(["call-1"])));

      expect(again).toEqual({ content: [{ type: "text", text: ALREADY_DISPATCHED_CALL_MESSAGE }], isError: true });
      expect(ALREADY_DISPATCHED_CALL_MESSAGE).toBe(
        "Not run again. This call was already run once on the approval given for it. Do not retry it; tell the user it was already attempted, and to check its result before asking for it again."
      );
      expect(callTool).toHaveBeenCalledTimes(1);
      // Told as every refusal is: the tool's listed name, the rule that
      // refused it, and nothing else.
      expect(onRefused.mock.calls).toEqual([[WRITE, DISPATCHED_BEFORE]]);
    });

    it("the sentence carries nothing of the call", async () => {
      const { tools } = build();
      const args = { title: "Quarterly numbers", body: "for-your-eyes-only" };
      await tools[WRITE]!.execute(args, call("call-quarterly", new Set(["call-quarterly"]), "run-quarterly"));

      const text = JSON.stringify(await tools[WRITE]!.execute(args, call("call-quarterly", new Set(["call-quarterly"]), "run-quarterly")));

      expect(text).toContain(ALREADY_DISPATCHED_CALL_MESSAGE);
      for (const value of [...Object.values(args), "call-quarterly", "run-quarterly", WRITE, USER]) expect(text).not.toContain(value);
    });

    it("only a call on the record is told so: every other refusal keeps the sentence for a call nobody approved", async () => {
      const { tools, callTool, onRefused } = build();
      // The call ran once.
      expect(await tools[WRITE]!.execute({}, call("call-1", new Set(["call-1"])))).toBe(OK);

      // The same call again, in a request that approves nothing.
      expect(await tools[WRITE]!.execute({}, call("call-1"))).toEqual(REFUSAL);
      expect(await tools[WRITE]!.execute({}, call("call-1", new Set()))).toEqual(REFUSAL);
      // In a request that approves it and names no run for it, or no user.
      expect(await tools[WRITE]!.execute({}, approving(USER, undefined))).toEqual(REFUSAL);
      expect(await tools[WRITE]!.execute({}, approving(USER, new Map()))).toEqual(REFUSAL);
      expect(await tools[WRITE]!.execute({}, approving(undefined, new Map([["call-1", new Set([RUN])]])))).toEqual(REFUSAL);
      // In a request that declines it, with an approval beside the no.
      const declining = request(new Set(["call-1"]));
      declining.set(DECLINED_CALLS_KEY, new Set(["call-1"]));
      expect(await tools[WRITE]!.execute({}, { toolCallId: "call-1", requestContext: declining })).toEqual(REFUSAL);
      // And a call that never ran, which nobody approved.
      expect(await tools[WRITE]!.execute({}, call("call-2"))).toEqual(REFUSAL);

      expect(callTool).toHaveBeenCalledTimes(1);
      // Each is told under the rule that refused it, and that rule is the
      // missing approval, for a call on the record as for any other.
      expect(onRefused.mock.calls).toEqual(Array.from({ length: 7 }, () => [WRITE, NO_APPROVAL]));
    });
  });

  it("a refusal is no dispatch: a call refused for want of approval, or declined, is not on record", async () => {
    const { tools, callTool } = build();
    expect(await tools[WRITE]!.execute({}, call("call-1"))).toEqual(REFUSAL);
    const declining = request(new Set(["call-2"]));
    declining.set(DECLINED_CALLS_KEY, new Set(["call-2"]));
    expect(await tools[WRITE]!.execute({}, { toolCallId: "call-2", requestContext: declining })).toEqual(REFUSAL);
    expect(callTool).not.toHaveBeenCalled();

    // Each is dispatched by a request that approves it.
    expect(await tools[WRITE]!.execute({ title: "a" }, call("call-1", new Set(["call-1"])))).toBe(OK);
    expect(await tools[WRITE]!.execute({ title: "b" }, call("call-2", new Set(["call-2"])))).toBe(OK);
    expect(callTool).toHaveBeenCalledTimes(2);
  });

  it("a call that asks for no approval is not on record, and is never held to the record", async () => {
    const { tools, callTool, onRefused } = build();
    const describes = { command: "info project-get" };
    for (let time = 0; time < 2; time++) {
      expect(await tools[READ]!.execute({}, call("call-1", new Set(["call-1"])))).toBe(OK);
      expect(await tools[PER_CALL]!.execute(describes, call("call-1", new Set(["call-1"])))).toBe(OK);
    }
    // And none of them stands in the record for a call that does ask.
    expect(await tools[WRITE]!.execute({}, call("call-1", new Set(["call-1"])))).toBe(OK);

    expect(callTool).toHaveBeenCalledTimes(5);
    expect(onRefused).not.toHaveBeenCalled();
  });

  describe("an approved call the request does not identify is dispatched for nobody", () => {
    const NOT_IDENTIFIED: Array<[string, unknown, unknown]> = [
      ["no runs on the request", USER, undefined],
      ["no run named for the call", USER, new Map()],
      ["a run named for another call only", USER, new Map([["call-2", new Set([RUN])]])],
      ["runs that are an object naming the call", USER, { "call-1": new Set([RUN]) }],
      ["a run that is not in a set", USER, new Map([["call-1", RUN]])],
      ["a run in a list", USER, new Map([["call-1", [RUN]]])],
      ["an empty set of runs", USER, new Map([["call-1", new Set()]])],
      ["a run that is empty", USER, new Map([["call-1", new Set([""])]])],
      ["a run that is no text, beside one that is", USER, new Map([["call-1", new Set([RUN, 1])]])],
      ["no user", undefined, new Map([["call-1", new Set([RUN])]])],
      ["a user that is empty", "", new Map([["call-1", new Set([RUN])]])],
      ["a user that is no text", 1, new Map([["call-1", new Set([RUN])]])],
    ];
    for (const [label, user, runs] of NOT_IDENTIFIED) {
      it(label, async () => {
        const { tools, callTool, onRefused } = build();
        expect(await tools[WRITE]!.execute({ title: "draft" }, approving(user, runs))).toEqual(REFUSAL);
        expect(callTool).not.toHaveBeenCalled();
        // Nothing says which call it is, so nothing says it was dispatched
        // before: it is told as a call with no approval.
        expect(onRefused.mock.calls).toEqual([[WRITE, NO_APPROVAL]]);
        // Nothing was put on record for it.
        expect(await tools[WRITE]!.execute({ title: "draft" }, call("call-1", new Set(["call-1"])))).toBe(OK);
      });
    }
  });

  it("a call approved under more than one run in one request is on record under each of them", async () => {
    const { tools, callTool } = build();
    const under = (id: string, runs: string[]) => {
      const requestContext = request(new Set([id]));
      requestContext.set(APPROVED_CALL_RUNS_KEY, new Map([[id, new Set(runs)]]));
      return { toolCallId: id, requestContext };
    };

    // The gate is told a call's id and the runs it was approved under, and
    // not which of them it is dispatching.
    expect(await tools[WRITE]!.execute({}, under("call-1", ["run-1", "run-2"]))).toBe(OK);
    expect(await tools[WRITE]!.execute({}, call("call-1", new Set(["call-1"]), "run-1"))).toEqual(ALREADY_RAN);
    expect(await tools[WRITE]!.execute({}, call("call-1", new Set(["call-1"]), "run-2"))).toEqual(ALREADY_RAN);

    // One on record under any of the runs is refused, and nothing is then
    // recorded under the others.
    expect(await tools[WRITE]!.execute({}, call("call-2", new Set(["call-2"]), "run-2"))).toBe(OK);
    expect(await tools[WRITE]!.execute({}, under("call-2", ["run-3", "run-2"]))).toEqual(ALREADY_RAN);
    expect(await tools[WRITE]!.execute({}, call("call-2", new Set(["call-2"]), "run-3"))).toBe(OK);
    expect(callTool).toHaveBeenCalledTimes(3);
  });

  describe("the record is bounded by count, and room is made from a user's own oldest entry", () => {
    function dispatcher() {
      const { tools } = build([WRITE]);
      return (id: string, user: string) => tools[WRITE]!.execute({}, call(id, new Set([id]), RUN, user));
    }

    it("a user at their share makes room from their own oldest dispatched call, and never from another user's", async () => {
      const dispatch = dispatcher();
      expect(await dispatch("another-user's", "user-a")).toBe(OK);
      expect(await dispatch("oldest", "user-b")).toBe(OK);
      for (let i = 1; i < MAX_DISPATCHED_PER_USER; i++) dispatchOnce("user-b", [RUN], `newer-${i}`);

      // At their share, every one of the user's calls is on record.
      expect(await dispatch("oldest", "user-b")).toEqual(ALREADY_RAN);
      expect(await dispatch("newer-1", "user-b")).toEqual(ALREADY_RAN);
      // One more makes room from that user's oldest.
      expect(await dispatch("one-more", "user-b")).toBe(OK);
      expect(await dispatch("newer-1", "user-b")).toEqual(ALREADY_RAN);
      expect(await dispatch("another-user's", "user-a")).toEqual(ALREADY_RAN);
      // The share holds the user's newest calls, so the room came from the oldest.
      expect(await dispatch("oldest", "user-b")).toBe(OK);
    });

    it("when the whole record is full, a user with entries still makes room from their own oldest", async () => {
      const dispatch = dispatcher();
      // Another user's call is the oldest entry of the whole record.
      expect(await dispatch("another-user's", "user-b")).toBe(OK);
      expect(await dispatch("first", "user-a")).toBe(OK);
      expect(await dispatch("second", "user-a")).toBe(OK);
      // Other users fill the rest of the record, each inside their own share.
      let entries = 3;
      for (let user = 0; entries < MAX_DISPATCHED_CALLS; user++) {
        for (let i = 0; i < MAX_DISPATCHED_PER_USER && entries < MAX_DISPATCHED_CALLS; i++, entries++) {
          dispatchOnce(`user-${user}`, [RUN], `call-${user}-${i}`);
        }
      }

      expect(await dispatch("third", "user-a")).toBe(OK);
      // Every other user's entries are where they were, the oldest included.
      expect(await dispatch("another-user's", "user-b")).toEqual(ALREADY_RAN);
      expect(dispatchOnce("user-0", [RUN], "call-0-0")).toBe("dispatched-before");
      expect(await dispatch("second", "user-a")).toEqual(ALREADY_RAN);
      // The room came from the user's own oldest.
      expect(await dispatch("first", "user-a")).toBe(OK);
    });
  });

  describe("an entry is kept for as long as an approval for its call can be verified, which is the life of the process", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("no length of time takes a dispatched call off the record", async () => {
      vi.useFakeTimers();
      const { tools, callTool, onRefused } = build();
      expect(await tools[WRITE]!.execute({}, call("call-1", new Set(["call-1"])))).toBe(OK);

      for (const later of [RUN_REGISTRY_TTL_MS + 1, 30 * 24 * 60 * 60 * 1000]) {
        vi.advanceTimersByTime(later);
        expect(await tools[WRITE]!.execute({}, call("call-1", new Set(["call-1"])))).toEqual(ALREADY_RAN);
      }
      expect(callTool).toHaveBeenCalledTimes(1);
      expect(onRefused.mock.calls).toEqual([[WRITE, DISPATCHED_BEFORE], [WRITE, DISPATCHED_BEFORE]]);
    });

    it("the record ends with the process, as the key that verifies an approval does", async () => {
      const { tools, callTool } = build();
      expect(await tools[WRITE]!.execute({}, call("call-1", new Set(["call-1"])))).toBe(OK);
      // What a restart does to the process's memory.
      resetRunRegistry();
      expect(await tools[WRITE]!.execute({}, call("call-1", new Set(["call-1"])))).toBe(OK);
      expect(callTool).toHaveBeenCalledTimes(2);
    });
  });
});

/* A step a skill run never takes is held back by its tool on a leg that may
 * not take it, and the tool is never called. A call that is held back was
 * not dispatched, so it is not put on the record of dispatched calls. A
 * call that is on the record is refused as one all the same. */
describe("a call its tool holds back is not a dispatched call", () => {
  const TRASHED = "gws-mcp__drive_delete_trashed_file";
  const item = { file_id: "fake-file-id-one", expected_name: "Fixture one.txt" };
  type Leg = "may take the step" | "may not";

  /** The tool as an ordinary conversation's leg is handed it: it asks for
   * approval on every call, and is held to the approvals. */
  function ordinary() {
    const built = build([READ, TRASHED], { neverStepsAllowed: true });
    expect(built.tools[TRASHED]!.requireApproval).toBe(true);
    return built;
  }
  /** The context of the call on a request that approves it, on a leg the
   * route says may take the step or may not. */
  function approvedOn(leg: Leg, id: string = "call-1") {
    const requestContext = request(new Set([id]));
    requestContext.set(NEVER_STEPS_ALLOWED_KEY, leg === "may take the step");
    return { toolCallId: id, requestContext };
  }
  const said = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]!.text;

  it("held back, an approved call gets its tool's own answer, the tool is not called, and the call is not on the record", async () => {
    const { tools, callTool, onRefused } = ordinary();

    const held = await tools[TRASHED]!.execute(item, approvedOn("may not"));
    expect(said(held)).toBe(APPROVAL_NOT_MATCHED_MESSAGE);
    expect(callTool).not.toHaveBeenCalled();
    // The hold is the tool's, and no refusal of the gate's.
    expect(onRefused).not.toHaveBeenCalled();

    // Not on the record: approved on a leg that may take the step, the call
    // is dispatched, and then it is on the record.
    expect(await tools[TRASHED]!.execute(item, approvedOn("may take the step"))).toBe(OK);
    expect(callTool.mock.calls).toEqual([[TRASHED, item]]);
    expect(await tools[TRASHED]!.execute(item, approvedOn("may take the step"))).toEqual(ALREADY_RAN);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("held back any number of times, it is still dispatched once when a leg may take it", async () => {
    const { tools, callTool } = ordinary();
    for (let time = 0; time < 3; time++) {
      expect(said(await tools[TRASHED]!.execute(item, approvedOn("may not")))).toBe(APPROVAL_NOT_MATCHED_MESSAGE);
    }
    expect(callTool).not.toHaveBeenCalled();
    expect(await tools[TRASHED]!.execute(item, approvedOn("may take the step"))).toBe(OK);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("a call the gate has dispatched is refused as one, in its own sentence, on every leg, one that would hold it included", async () => {
    const { tools, callTool, onRefused } = ordinary();
    expect(await tools[TRASHED]!.execute(item, approvedOn("may take the step"))).toBe(OK);

    expect(await tools[TRASHED]!.execute(item, approvedOn("may not"))).toEqual(ALREADY_RAN);
    expect(await tools[TRASHED]!.execute(item, approvedOn("may take the step"))).toEqual(ALREADY_RAN);

    expect(callTool).toHaveBeenCalledTimes(1);
    expect(onRefused.mock.calls).toEqual([[TRASHED, DISPATCHED_BEFORE], [TRASHED, DISPATCHED_BEFORE]]);
  });

  it("a call this request did not approve is refused before its tool is asked anything, on either leg", async () => {
    const { tools, callTool, onRefused } = ordinary();
    for (const leg of ["may not", "may take the step"] as Leg[]) {
      const requestContext = request();
      requestContext.set(NEVER_STEPS_ALLOWED_KEY, leg === "may take the step");
      expect(await tools[TRASHED]!.execute(item, { toolCallId: "call-1", requestContext }), leg).toEqual(REFUSAL);
    }
    expect(callTool).not.toHaveBeenCalled();
    expect(onRefused.mock.calls).toEqual([[TRASHED, NO_APPROVAL], [TRASHED, NO_APPROVAL]]);
  });
});

/* A refusal is told once, with the tool's listed name and the rule that
 * refused the call: this request holds no approval for it, or the gate
 * dispatched it before. */
describe("a refusal is told with the rule that refused it", () => {
  it("a call nobody approved is told once as not approved, and the tool is not called", async () => {
    const { tools, callTool, onRefused } = build();
    expect(await tools[WRITE]!.execute({ title: "draft" }, call("call-1"))).toEqual(REFUSAL);
    expect(onRefused.mock.calls).toEqual([[WRITE, "not_approved"]]);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("a call the user declined is told once as not approved, with an approval beside the no or without, and the tool is not called", async () => {
    for (const approved of [new Set<string>(), new Set(["call-1"])]) {
      const { tools, callTool, onRefused } = build();
      const requestContext = request(approved);
      requestContext.set(DECLINED_CALLS_KEY, new Set(["call-1"]));
      expect(await tools[WRITE]!.execute({ title: "draft" }, { toolCallId: "call-1", requestContext })).toEqual(REFUSAL);
      expect(onRefused.mock.calls).toEqual([[WRITE, "not_approved"]]);
      expect(callTool).not.toHaveBeenCalled();
    }
  });

  it("an approved call with no run named, or no user, is told once as not approved, and the tool is not called", async () => {
    const named = new Map([["call-1", new Set([RUN])]]);
    for (const [user, runs] of [[USER, undefined], [USER, new Map()], [undefined, named]] as Array<[unknown, unknown]>) {
      const { tools, callTool, onRefused } = build();
      const requestContext = new RequestContext();
      requestContext.set(APPROVED_CALLS_KEY, new Set(["call-1"]));
      if (user !== undefined) requestContext.set(USER_ID_CONTEXT_KEY, user);
      if (runs !== undefined) requestContext.set(APPROVED_CALL_RUNS_KEY, runs);
      expect(await tools[WRITE]!.execute({ title: "draft" }, { toolCallId: "call-1", requestContext })).toEqual(REFUSAL);
      expect(onRefused.mock.calls).toEqual([[WRITE, "not_approved"]]);
      expect(callTool).not.toHaveBeenCalled();
    }
  });

  it("a call the gate dispatched before is told once as already dispatched, and the tool is not called for it", async () => {
    const { tools, callTool, onRefused } = build();
    expect(await tools[WRITE]!.execute({ title: "a" }, call("call-1", new Set(["call-1"])))).toBe(OK);
    expect(onRefused).not.toHaveBeenCalled();

    expect(await tools[WRITE]!.execute({ title: "a" }, call("call-1", new Set(["call-1"])))).toEqual(ALREADY_RAN);

    expect(onRefused.mock.calls).toEqual([[WRITE, "already_dispatched"]]);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("the rule is told with the sentence it answers: the two never cross", async () => {
    const { tools, onRefused } = build();
    const sentence = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]!.text;

    expect(sentence(await tools[WRITE]!.execute({}, call("call-1")))).toBe(UNAPPROVED_CALL_MESSAGE);
    expect(onRefused.mock.calls.at(-1)).toEqual([WRITE, "not_approved"]);

    expect(await tools[WRITE]!.execute({}, call("call-2", new Set(["call-2"])))).toBe(OK);
    expect(sentence(await tools[WRITE]!.execute({}, call("call-2", new Set(["call-2"]))))).toBe(ALREADY_DISPATCHED_CALL_MESSAGE);
    expect(onRefused.mock.calls.at(-1)).toEqual([WRITE, "already_dispatched"]);
    expect(onRefused).toHaveBeenCalledTimes(2);
  });

  it("what is told is the tool's listed name and one of two fixed strings, and nothing of the call", async () => {
    const { tools, onRefused } = build();
    const args = { title: "Quarterly numbers", body: "for-your-eyes-only" };
    const approved = () => call("call-quarterly", new Set(["call-quarterly"]), "run-quarterly");

    await tools[WRITE]!.execute(args, call("call-quarterly", undefined, "run-quarterly"));
    await tools[WRITE]!.execute(args, approved());
    await tools[WRITE]!.execute(args, approved());

    expect(onRefused.mock.calls).toEqual([[WRITE, "not_approved"], [WRITE, "already_dispatched"]]);
    const told = JSON.stringify(onRefused.mock.calls);
    for (const value of [...Object.values(args), "call-quarterly", "run-quarterly", USER]) expect(told).not.toContain(value);
  });
});

describe("what the check leaves alone", () => {
  it("the approval each tool asks for, so the card still appears", () => {
    const { tools, wrapped } = build();
    expect(tools[READ]!.requireApproval).toBe(false);
    expect(tools[WRITE]!.requireApproval).toBe(true);
    expect(tools[UNKNOWN]!.requireApproval).toBe(true);
    expect(typeof tools[PER_CALL]!.requireApproval).toBe("function");
    for (const name of Object.keys(wrapped)) {
      expect(tools[name]!.requireApproval, name).toBe(wrapped[name]!.requireApproval);
    }
  });

  it("a tool that asks for nothing, the order of the tools, and everything else on a tool", () => {
    const { tools, wrapped } = build();
    expect(Object.keys(tools)).toEqual(Object.keys(wrapped));
    // Not wrapped at all: the very same object.
    expect(tools[READ]).toBe(wrapped[READ]);
    for (const name of [WRITE, UNKNOWN, PER_CALL]) {
      const { execute: _guarded, ...rest } = tools[name]!;
      const { execute: _original, ...before } = wrapped[name]!;
      expect(rest, name).toEqual(before);
    }
    // The prompt-cache mark stays on the last tool of the set.
    expect(tools[PER_CALL]!.providerOptions).toEqual(wrapped[PER_CALL]!.providerOptions);
    expect(tools[PER_CALL]!.providerOptions).toBeDefined();
  });
});

/* Deleting a file from the Trash for good cannot be undone. Nothing in the
 * approval path remembers a yes: an approval is the id of one call, taken
 * out as that call is dispatched, so each delete needs its own. */
describe("deleting a trashed file for good is approved one call at a time", () => {
  const DELETE = "gws-mcp__drive_delete_trashed_file";

  it("asks on every call, and a yes to one delete approves no later one, in the same request or the next", async () => {
    // An ordinary conversation's leg, which the route says may take this step.
    const { tools, callTool, onRefused } = build([READ, DELETE], { neverStepsAllowed: true });
    // Every call asks: a plain yes, with no per-call rule that could wave one through.
    expect(tools[DELETE]!.requireApproval).toBe(true);

    const first = { file_id: "fake-file-id-one", expected_name: "Fixture one.txt" };
    const second = { file_id: "fake-file-id-two", expected_name: "Fixture two.txt" };
    const approved = new Set(["call-1"]);
    // As the route builds it: the approved call, and the run it was approved under.
    const requestContext = request(approved);
    // The route's word that this leg is an ordinary conversation's.
    requestContext.set(NEVER_STEPS_ALLOWED_KEY, true);

    expect(await tools[DELETE]!.execute(first, { toolCallId: "call-1", requestContext })).toBe(OK);
    // The approval is spent: nothing is left for another call to use.
    expect(approved.size).toBe(0);
    // Another file, the same file again, and the same call id again are each refused.
    expect(await tools[DELETE]!.execute(second, { toolCallId: "call-2", requestContext })).toEqual(REFUSAL);
    expect(await tools[DELETE]!.execute(first, { toolCallId: "call-3", requestContext })).toEqual(REFUSAL);
    expect(await tools[DELETE]!.execute(first, { toolCallId: "call-1", requestContext })).toEqual(REFUSAL);
    // A later request starts with no approval, and nothing but a call's own id gives one.
    expect(await tools[DELETE]!.execute(second, call("call-4"))).toEqual(REFUSAL);
    for (const broad of [true, "*", new Set([DELETE]), new Set(["*"]), new Set(["drive_delete_trashed_file"]), { [DELETE]: true }]) {
      expect(await tools[DELETE]!.execute(second, call("call-5", broad))).toEqual(REFUSAL);
    }

    expect(callTool.mock.calls).toEqual([[DELETE, first]]);
    expect(onRefused.mock.calls).toEqual(Array.from({ length: 10 }, () => [DELETE, NO_APPROVAL]));
  });
});
