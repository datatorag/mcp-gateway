/**
 * A request's tools take their policy from that request's own context, and
 * from nowhere else.
 *
 * The agent runtime keeps the request context of a run that is waiting on
 * an answer. When the run is resumed, it copies each kept key that the
 * resuming request does not have into that request's own context, where it
 * stays for the rest of the request. The first part of this file holds that
 * behavior in view, on the real runtime with a scripted model, together
 * with what keeps a kept value out: the request having a value of its own.
 *
 * So every key that decides what a request's tools may do is given a value
 * when the context is built, one that means "not" until the request says
 * otherwise. The second part holds that list complete.
 */
import { describe, expect, it } from "vitest";
import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { InMemoryStore } from "@mastra/core/storage";
import { RequestContext } from "@mastra/core/request-context";
import { Memory } from "@mastra/memory";
import { handleChatStream } from "@mastra/ai-sdk";
import { MockLanguageModelV3 } from "ai/test";
import * as client from "./client";
import {
  APPROVED_CALL_RUNS_KEY,
  APPROVED_CALLS_KEY,
  buildPluginRequestContext,
  DECLINED_CALLS_KEY,
  NEVER_STEPS_ALLOWED_KEY,
  POLICY_CONTEXT_DEFAULTS,
  SKILL_BUILTIN_COUNT_KEY,
  SKILL_RUN_ATTENDED_KEY,
  SKILL_RUN_CALLS_KEY,
  SKILL_RUN_CONTEXT_KEY,
  SKILL_TOOL_COUNT_KEY,
  USER_ID_CONTEXT_KEY,
} from "./client";

describe("what the runtime does with a waiting run's request context", () => {
  const OPENING = [{ id: "u1", role: "user", parts: [{ type: "text", text: "go" }] }];

  /** An agent whose one tool always asks. Its model calls the tool once for
   * each of the first `runs` turns, then only talks. `seen` is what each
   * resolution of its tools read. */
  function setup(runs = 1) {
    let step = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        step += 1;
        const calls = step <= runs;
        const parts: unknown[] = [{ type: "stream-start", warnings: [] }];
        if (calls) {
          parts.push({ type: "tool-call", toolCallId: `call-${step}`, toolName: "write", input: JSON.stringify({ title: "draft" }) });
        } else {
          parts.push({ type: "text-start", id: "t0" }, { type: "text-delta", id: "t0", delta: "done" }, { type: "text-end", id: "t0" });
        }
        parts.push({
          type: "finish",
          finishReason: calls ? "tool-calls" : "stop",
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
    const seen: unknown[] = [];
    const storage = new InMemoryStore();
    const agent = new Agent({
      id: "kept",
      name: "kept",
      instructions: "test",
      model: () => model as never,
      tools: ({ requestContext }: { requestContext: RequestContext }) => {
        seen.push(requestContext.get("mode"));
        return {
          write: {
            description: "",
            inputSchema: { type: "object", properties: { title: { type: "string" } } },
            requireApproval: true,
            execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
          },
        } as never;
      },
      memory: new Memory({ storage, options: { lastMessages: 5 } }),
    } as never);
    return { mastra: new Mastra({ storage, agents: { kept: agent }, logger: false }), seen };
  }

  async function leg(mastra: Mastra, messages: unknown[], requestContext: RequestContext, run?: number) {
    const stream = await handleChatStream({
      mastra,
      agentId: "kept",
      version: "v6",
      params: {
        messages,
        memory: { thread: `thread-${run ?? 1}`, resource: "user-1" },
        requestContext,
        ...(run ? { runId: `run-${run}` } : {}),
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

  /** Starts run number `run` with the given context, sees it wait on its
   * card, and hands back the card answered with yes. */
  async function waitingRun(mastra: Mastra, started: RequestContext, run = 1) {
    const first = await leg(mastra, OPENING, started, run);
    const asked = first.find((c) => c.type === "tool-approval-request");
    expect(asked).toMatchObject({ approvalId: `run-${run}::call-${run}` });
    return {
      type: "tool-write",
      toolCallId: `call-${run}`,
      state: "approval-responded",
      input: { title: "draft" },
      approval: { id: asked!.approvalId, approved: true },
    };
  }
  /** The conversation that answers the given cards. */
  const answering = (...parts: unknown[]) => [...OPENING, { id: "a1", role: "assistant", parts }];

  function startedWith(values: Record<string, unknown>) {
    const context = new RequestContext();
    for (const [key, value] of Object.entries(values)) context.set(key, value);
    return context;
  }

  it("copies a kept key the resuming request lacks into that request's own context", async () => {
    const { mastra } = setup();
    const card = await waitingRun(mastra, startedWith({ mode: "kept", flag: true, count: 3 }));

    const resuming = new RequestContext();
    expect(resuming.has("mode")).toBe(false);
    await leg(mastra, answering(card), resuming);

    // The request never set these. They are the waiting run's.
    expect(resuming.get("mode")).toBe("kept");
    expect(resuming.get("flag")).toBe(true);
    expect(resuming.get("count")).toBe(3);
  });

  it("so a second run resumed by the same request resolves its tools on the first run's kept keys", async () => {
    const { mastra, seen } = setup(2);
    const first = await waitingRun(mastra, startedWith({ mode: "kept" }), 1);
    const second = await waitingRun(mastra, startedWith({}), 2);
    // The second run was started, and resolved its tools, with no such key.
    expect(seen.at(-1)).toBeUndefined();

    const resuming = new RequestContext();
    await leg(mastra, answering(first, second), resuming);

    expect(seen.at(-1)).toBe("kept");
  });

  it("leaves alone a key the resuming request has, whatever its value: null and false count as having one", async () => {
    for (const mine of ["mine", null, false, 0, ""]) {
      const { mastra, seen } = setup(2);
      const first = await waitingRun(mastra, startedWith({ mode: "kept" }), 1);
      const second = await waitingRun(mastra, startedWith({}), 2);

      const resuming = new RequestContext();
      resuming.set("mode", mine);
      expect(resuming.has("mode")).toBe(true);
      await leg(mastra, answering(first, second), resuming);

      expect(resuming.get("mode"), String(mine)).toBe(mine);
      expect(seen.at(-1), String(mine)).toBe(mine);
    }
  });

  it("hands a kept set back as whatever the store kept, so a reader never trusts one it did not make", async () => {
    const { mastra } = setup();
    const card = await waitingRun(mastra, startedWith({ approved: new Set(["call-9"]) }));

    const lacking = new RequestContext();
    await leg(mastra, answering(card), lacking);
    // Copied in when the request has no value of its own. This store keeps
    // values as they are, so what comes back is a set, with what it held; a
    // store that writes them out hands back a plain object. Either way it is
    // not the request's.
    expect(lacking.has("approved")).toBe(true);
    expect(lacking.get("approved")).toEqual(new Set(["call-9"]));

    const { mastra: again } = setup();
    const card2 = await waitingRun(again, startedWith({ approved: new Set(["call-9"]) }));
    const mine = new Set<string>();
    const having = new RequestContext();
    having.set("approved", mine);
    await leg(again, answering(card2), having);
    // Left alone when it has: the request's own empty set, and nothing in it.
    expect(having.get("approved")).toBe(mine);
    expect(mine.size).toBe(0);
  });
});

describe("every policy key has a value from the start", () => {
  it("the context a request is built with holds each one, with the value that means not", () => {
    const context = buildPluginRequestContext({ userId: "user-1" });
    expect(context.get(USER_ID_CONTEXT_KEY)).toBe("user-1");
    for (const key of Object.keys(POLICY_CONTEXT_DEFAULTS)) expect(context.has(key), key).toBe(true);

    expect(context.get(SKILL_RUN_CONTEXT_KEY)).toBeNull();
    expect(context.get(SKILL_RUN_ATTENDED_KEY)).toBe(false);
    expect(context.get(APPROVED_CALLS_KEY)).toEqual(new Set());
    expect(context.get(APPROVED_CALL_RUNS_KEY)).toEqual(new Map());
    expect(context.get(DECLINED_CALLS_KEY)).toEqual(new Set());
    expect(context.get(SKILL_RUN_CALLS_KEY)).toBeNull();
    // The safe side: a step a skill run never takes is held unless a request says otherwise.
    expect(context.get(NEVER_STEPS_ALLOWED_KEY)).toBe(false);
  });

  it("gives each context sets of its own: one request's approvals are never another's", () => {
    const one = buildPluginRequestContext({ userId: "user-1" });
    const two = buildPluginRequestContext({ userId: "user-1" });
    (one.get(APPROVED_CALLS_KEY) as Set<string>).add("call-1");
    (one.get(DECLINED_CALLS_KEY) as Set<string>).add("call-2");
    expect(two.get(APPROVED_CALLS_KEY)).toEqual(new Set());
    expect(two.get(DECLINED_CALLS_KEY)).toEqual(new Set());
    expect(two.get(APPROVED_CALLS_KEY)).not.toBe(one.get(APPROVED_CALLS_KEY));
    (one.get(APPROVED_CALL_RUNS_KEY) as Map<string, Set<string>>).set("call-1", new Set(["run-1"]));
    expect(two.get(APPROVED_CALL_RUNS_KEY)).toEqual(new Map());
  });

  it("no context key this module names is left out: each is the user, a policy key, or one that only reports", () => {
    /* The two counts are written by the tool resolver on a skill run and
     * read only when a model call is reported. They decide nothing. */
    const ONLY_REPORTED = [SKILL_TOOL_COUNT_KEY, SKILL_BUILTIN_COUNT_KEY];
    const named = Object.entries(client)
      .filter(([name, value]) => name.endsWith("_KEY") && typeof value === "string")
      .map(([, value]) => value as string);
    expect(named.length).toBeGreaterThanOrEqual(8);
    const placed = new Set([USER_ID_CONTEXT_KEY, ...Object.keys(POLICY_CONTEXT_DEFAULTS), ...ONLY_REPORTED]);
    for (const key of named) expect(placed.has(key), `${key} has no value from the start`).toBe(true);
    // And nothing is listed that the module no longer names.
    for (const key of placed) expect(named, key).toContain(key);
  });
});
