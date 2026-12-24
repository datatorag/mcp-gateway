/**
 * A tool that asks for approval is dispatched only for a call the user
 * approved in this request.
 *
 * The runtime asks, through `requireApproval`. This is the second half: the
 * tool set the model is handed holds each such call against the approvals
 * the chat route verified and put on the request context. A gated call that
 * was not approved in this request is refused, whatever the runtime decided.
 *
 * Judged where the write gate is judged: at the `callTool` the wrapper was
 * given. If a name is in its calls, the call left the agent layer.
 */
import { describe, expect, it, vi } from "vitest";
import { RequestContext } from "@mastra/core/request-context";
import type { ToolsInput } from "@mastra/core/agent";
import { APPROVED_CALLS_KEY, UNAPPROVED_CALL_MESSAGE, approvedCallsOnly, wrapMcpTools } from "./client";

const WRITE = "gws-mcp__docs_create";
const UNKNOWN = "gws-mcp__totally_new_tool";
const READ = "gws-mcp__docs_get";
// One name that both describes and changes: its approval is decided per call.
const PER_CALL = "posthog__exec";
const OK = { content: [{ type: "text", text: "ok" }] };
const REFUSAL = { content: [{ type: "text", text: UNAPPROVED_CALL_MESSAGE }], isError: true };

type Guarded = {
  requireApproval: unknown;
  description?: string;
  providerOptions?: unknown;
  execute: (input: unknown, ctx?: unknown) => Promise<unknown>;
};

function build(names: string[] = [READ, WRITE, UNKNOWN, PER_CALL]) {
  const callTool = vi.fn(async (_name: string, _args: Record<string, unknown>) => OK);
  const onRefused = vi.fn();
  const wrapped = wrapMcpTools(
    names.map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })),
    callTool
  );
  const tools = approvedCallsOnly(wrapped, onRefused) as unknown as Record<string, Guarded>;
  return { tools, wrapped: wrapped as unknown as Record<string, Guarded>, callTool, onRefused };
}

/** The context of one tool call, as the runtime hands it to `execute`, on a
 * request whose context holds the given approvals (none when left out). */
function call(toolCallId: string | null, approved?: unknown) {
  const requestContext = new RequestContext();
  if (approved !== undefined) requestContext.set(APPROVED_CALLS_KEY, approved);
  return { ...(toolCallId === null ? {} : { toolCallId }), requestContext };
}

describe("a fresh turn approves nothing", () => {
  it("a gated call that was not approved in this request is refused, whatever the runtime decided", async () => {
    const { tools, callTool, onRefused } = build();

    expect(await tools[WRITE]!.execute({ title: "draft" }, call("call-1"))).toEqual(REFUSAL);
    expect(await tools[UNKNOWN]!.execute({}, call("call-2"))).toEqual(REFUSAL);

    expect(callTool).not.toHaveBeenCalled();
    // Each refusal is told, with the tool's listed name and nothing else.
    expect(onRefused.mock.calls).toEqual([[WRITE], [UNKNOWN]]);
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
    expect(onRefused.mock.calls).toEqual([[PER_CALL], [PER_CALL], [PER_CALL]]);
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
    const requestContext = new RequestContext();
    requestContext.set(APPROVED_CALLS_KEY, new Set(["call-1"]));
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
      expect(onRefused.mock.calls).toEqual([[WRITE]]);
    });
  }

  it("an approval is for one call: the next call of the same tool is refused", async () => {
    const { tools, callTool } = build();
    const requestContext = new RequestContext();
    requestContext.set(APPROVED_CALLS_KEY, new Set(["call-1"]));
    expect(await tools[WRITE]!.execute({ title: "a" }, { toolCallId: "call-1", requestContext })).toBe(OK);
    expect(await tools[WRITE]!.execute({ title: "b" }, { toolCallId: "call-2", requestContext })).toEqual(REFUSAL);
    expect(callTool.mock.calls).toEqual([[WRITE, { title: "a" }]]);
  });
});

describe("one approval dispatches one call", () => {
  it("is used up by the call it dispatches: the same id a second time is refused", async () => {
    const { tools, callTool, onRefused } = build();
    const approved = new Set(["call-1", "call-2"]);
    const requestContext = new RequestContext();
    requestContext.set(APPROVED_CALLS_KEY, approved);
    const ctx = { toolCallId: "call-1", requestContext };

    expect(await tools[WRITE]!.execute({ title: "a" }, ctx)).toBe(OK);
    expect(approved).toEqual(new Set(["call-2"]));

    expect(await tools[WRITE]!.execute({ title: "a" }, ctx)).toEqual(REFUSAL);
    // Not on another tool either.
    expect(await tools[UNKNOWN]!.execute({}, ctx)).toEqual(REFUSAL);
    expect(callTool.mock.calls).toEqual([[WRITE, { title: "a" }]]);
    expect(onRefused.mock.calls).toEqual([[WRITE], [UNKNOWN]]);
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
    const requestContext = new RequestContext();
    requestContext.set(APPROVED_CALLS_KEY, approved);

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
      expect(onRefused.mock.calls, String(flag)).toEqual([["thing"]]);
      // And with the user's approval it runs.
      expect(await tools.thing!.execute({}, call("call-1", new Set(["call-1"]))), String(flag)).toBe(OK);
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
      expect(onRefused.mock.calls).toEqual([["later"]]);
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
    expect(onRefused).toHaveBeenCalledTimes(1);
    expect(callTool).not.toHaveBeenCalled();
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
