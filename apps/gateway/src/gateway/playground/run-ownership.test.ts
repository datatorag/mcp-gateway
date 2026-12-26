import { describe, it, expect } from "vitest";
import { handleChatStream } from "@mastra/ai-sdk";
import {
  answersGivenNow, answersToResume, declinedOnLastMessage, deriveThreadId, findApprovalAnswers, findApprovalTargets, MAX_APPROVAL_ID_LENGTH, mintRunId, ownsRunId,
  withoutHandedOnAnswers,
} from "./run-ownership";

/** The primitives the approval gate is built out of.
 *
 * The gate is proved end to end, against a real MCP server, in
 * `../app/api/playground/chat/route.ownership.test.ts` — that file answers
 * "can B execute A's write". This one pins the properties that make the answer
 * hold: that a run id names exactly one owner, that a hostile request body
 * cannot smuggle an approval past the scan, and that a thread id cannot cross
 * accounts. */

describe("run ids", () => {
  it("verifies for the user it was minted for, and nobody else", () => {
    const runId = mintRunId("user-a");

    expect(ownsRunId("user-a", runId)).toBe(true);
    expect(ownsRunId("user-b", runId)).toBe(false);
    // Not a prefix or substring match: near-misses on the id are still misses.
    expect(ownsRunId("user-a ", runId)).toBe(false);
    expect(ownsRunId("", runId)).toBe(false);
  });

  it("is unguessable rather than merely unique", () => {
    const first = mintRunId("user-a");
    const second = mintRunId("user-a");

    expect(first).not.toBe(second);
    // Two ids for the SAME user share no tag, so seeing one teaches nothing
    // about the next.
    expect(first.split("~")[1]).not.toBe(second.split("~")[1]);
  });

  it("cannot be forged by pasting a user id into a well-formed shape", () => {
    // The obvious attack if ownership were encoded rather than authenticated.
    expect(ownsRunId("user-a", "nonce~user-a")).toBe(false);
    expect(ownsRunId("user-a", `nonce~${Buffer.from("user-a").toString("base64url")}`)).toBe(false);
  });

  it("rejects malformed ids instead of throwing", () => {
    // These arrive from a request body, so the failure mode has to be `false`,
    // not an exception that some caller might interpret as a pass.
    for (const candidate of ["", "~", "no-separator", "~tag-only", "nonce~"]) {
      expect(ownsRunId("user-a", candidate)).toBe(false);
    }
  });

  it("never contains the separator the runtime splits approval ids on", () => {
    // A run id containing `::` would be torn apart at the wrong place when the
    // runtime recovers it, and would never verify.
    for (let i = 0; i < 200; i += 1) {
      expect(mintRunId(`user-${i}`)).not.toContain("::");
    }
  });
});

describe("finding approval responses in a request body", () => {
  const target = (approvalId: string, approved = true) => ({
    role: "assistant",
    parts: [{ state: "approval-responded", toolCallId: "c1", approval: { id: approvalId, approved } }],
  });

  it("finds a decision anywhere in the history, not only on the last message", () => {
    const found = findApprovalTargets([
      { role: "user", parts: [{ type: "text", text: "hi" }] },
      target("run-one::c1"),
      { role: "user", parts: [{ type: "text", text: "again" }] },
      target("run-two::c2", false),
    ]);

    // Deliberately broader than what the runtime acts on: anything it could
    // resume has already been seen here, whatever its extractor does next.
    expect(found).toEqual([
      { runId: "run-one", approved: true },
      { runId: "run-two", approved: false },
    ]);
  });

  it("splits a run id containing colons at the LAST separator", () => {
    expect(findApprovalTargets([target("a::b::c1")])).toEqual([
      { runId: "a::b", approved: true },
    ]);
  });

  it("ignores parts that are not a settled decision", () => {
    const found = findApprovalTargets([
      { role: "assistant", parts: [{ state: "input-available", approval: { id: "r::c" } }] },
      { role: "assistant", parts: [{ state: "approval-responded" }] },
      { role: "assistant", parts: [{ state: "approval-responded", approval: { id: 42 } }] },
      // Empty run id — never something we minted.
      { role: "assistant", parts: [{ state: "approval-responded", approval: { id: "::c" } }] },
      // A user message cannot carry a decision, whatever it claims.
      { role: "user", parts: [{ state: "approval-responded", approval: { id: "r::c" } }] },
    ]);

    expect(found).toEqual([]);
  });

  it("survives a body that is hostile rather than merely wrong", () => {
    // Straight off the wire, so every level is untrusted until proven.
    for (const body of [null, undefined, "string", 7, {}, [null], [{ parts: null }], [[]]]) {
      expect(findApprovalTargets(body)).toEqual([]);
    }
  });

  it("treats anything other than an explicit true as a denial", () => {
    expect(findApprovalTargets([target("r::c1", "yes" as never)])).toEqual([
      { runId: "r", approved: false },
    ]);
  });
});

describe("what an approval answer names", () => {
  const part = (approvalId: string, toolCallId: unknown, approved: unknown = true, type: unknown = "tool-gws-mcp__docs_create") => ({
    role: "assistant",
    parts: [{ type, state: "approval-responded", toolCallId, approval: { id: approvalId, approved } }],
  });

  it("carries the id as it was sent and the call it answers", () => {
    expect(findApprovalAnswers([part("run-one::c1", "c1"), part("a::b::c2", "c2", false)])).toEqual([
      { runId: "run-one", approved: true, approvalId: "run-one::c1", toolCallId: "c1" },
      { runId: "a::b", approved: false, approvalId: "a::b::c2", toolCallId: "c2" },
    ]);
  });

  it("names no call when the part is for another call, or for none", () => {
    for (const toolCallId of ["c2", undefined, null, 7, ""]) {
      expect(findApprovalAnswers([part("r::c1", toolCallId)])).toEqual([
        { runId: "r", approved: true, approvalId: "r::c1", toolCallId: null },
      ]);
    }
    // An id with nothing after the separator names no call either.
    expect(findApprovalAnswers([part("r::", "")])[0]!.toolCallId).toBeNull();
  });

  it("names a call only on a tool call's own part", () => {
    for (const type of ["tool-gws-mcp__docs_create", "tool-x", "dynamic-tool"]) {
      expect(findApprovalAnswers([part("r::c1", "c1", true, type)])[0]!.toolCallId, type).toBe("c1");
    }
    for (const type of ["text", "data-note", "tool", "Tool-x", "dynamic-tool-x", "", 7, null, { startsWith: () => true }]) {
      // Still found, so the ownership gate still reads it; it names no call.
      expect(findApprovalAnswers([part("r::c1", "c1", true, type)]), String(type)).toEqual([
        { runId: "r", approved: true, approvalId: "r::c1", toolCallId: null },
      ]);
    }
  });

  it("finds exactly the decisions the ownership gate checks, in the same order", () => {
    const body = [
      part("run-one::c1", "c1"),
      { role: "user", parts: [{ state: "approval-responded", approval: { id: "r::c" } }] },
      { role: "assistant", parts: [{ state: "approval-responded", approval: { id: "::c" } }] },
      part("run-two::c2", "other", "yes"),
    ];
    expect(findApprovalAnswers(body).map(({ runId, approved }) => ({ runId, approved }))).toEqual(
      findApprovalTargets(body)
    );
    expect(findApprovalTargets(body)).toHaveLength(2);
    for (const hostile of [null, undefined, "string", 7, {}, [null], [{ parts: null }], [[]]]) {
      expect(findApprovalAnswers(hostile)).toEqual([]);
    }
  });
});

/* The chat route calls a request an answer leg, which claims no run, exactly
 * when `answersToResume` finds an answer. The runtime decides for itself
 * whether to resume a waiting call or start a run, with a reader it does not
 * export. So the runtime itself is run here, on the same requests, with an
 * agent that only records which of the two it was asked to do. The two
 * readings must be one: every run is counted once, when it starts. */
describe("an answer leg is what the runtime resumes", () => {
  type RuntimeReading = { does: "resumes"; calls: string[] } | { does: "starts a run" } | { does: "refuses" };

  /** What the runtime does with a request: which waiting calls it tries to
   * resume, or that it starts a run, or that it refuses the request. */
  async function runtimeReading(messages: unknown[], trigger?: string): Promise<RuntimeReading> {
    const resumed: string[] = [];
    let started = false;
    const agent = {
      stream: async () => {
        started = true;
        throw new Error("a run would start here");
      },
      resumeStream: async (_answer: unknown, options: { runId: string; toolCallId: string }) => {
        resumed.push(`${options.runId}::${options.toolCallId}`);
        // What the runtime says of a call that is not waiting.
        throw Object.assign(new Error("nothing is waiting"), { id: "AGENT_RESUME_NO_SNAPSHOT_FOUND" });
      },
    };
    try {
      const stream = await handleChatStream({
        mastra: { getAgentById: () => agent } as never,
        agentId: "any",
        version: "v6",
        params: { messages, ...(trigger ? { trigger } : {}) } as never,
        onError: () => "refused",
      });
      const reader = (stream as unknown as ReadableStream<unknown>).getReader();
      for (;;) if ((await reader.read()).done) break;
    } catch {
      // A run that would start, or a request the runtime cannot read.
    }
    if (resumed.length > 0) return { does: "resumes", calls: resumed };
    return started ? { does: "starts a run" } : { does: "refuses" };
  }

  /** The route's reading of the same request, in the same words. */
  function routeReading(messages: unknown[], trigger?: string): RuntimeReading {
    const calls = [...new Set(answersToResume(messages, trigger ?? "submit-message").map((a) => `${a.runId}::${a.toolCallId}`))];
    return calls.length > 0 ? { does: "resumes", calls } : { does: "starts a run" };
  }

  const USER = { id: "u1", role: "user", parts: [{ type: "text", text: "go" }] };
  const assistant = (...parts: unknown[]) => ({ id: "a1", role: "assistant", parts });
  const answer = (id: string, over: Record<string, unknown> = {}) => ({
    type: "tool-gws-mcp__docs_create",
    toolCallId: id.slice(id.lastIndexOf("::") + 2),
    state: "approval-responded",
    input: {},
    approval: { id, approved: true },
    ...over,
  });

  const REQUESTS: Array<[string, unknown[], string?]> = [
    ["an answer on a tool call's part", [USER, assistant(answer("r::c1"))]],
    ["an answer that says no", [USER, assistant(answer("r::c1", { approval: { id: "r::c1", approved: false } }))]],
    ["an answer on a dynamic tool part", [USER, assistant(answer("r::c1", { type: "dynamic-tool", toolName: "x" }))]],
    ["a run id that holds the separator", [USER, assistant(answer("a::b::c1"))]],
    ["two answers for two runs", [USER, assistant(answer("r1::c1"), answer("r2::c2"))]],
    ["the same answer twice", [USER, assistant(answer("r::c1"), answer("r::c1"))]],
    ["an answer in an earlier assistant message", [USER, assistant(answer("r::c1")), assistant({ type: "text", text: "ok" })]],
    ["an answer the runtime acts on beside ones it does not", [USER, assistant(answer("r::c1", { type: "text" }), answer("r::c2"), answer("r::c3", { toolCallId: "c9" }))]],
    ["an answer on a text part", [USER, assistant(answer("r::c1", { type: "text", text: "sure" }))]],
    ["an answer on a data part", [USER, assistant(answer("r::c1", { type: "data-note" }))]],
    ["an answer on a part that names another call", [USER, assistant(answer("r::c1", { toolCallId: "c2" }))]],
    ["an answer on a part that names no call", [USER, assistant(answer("r::c1", { toolCallId: undefined }))]],
    ["an answer whose id names no call", [USER, assistant(answer("r::", { toolCallId: "" }))]],
    ["an id with no separator", [USER, assistant(answer("rc1", { toolCallId: "rc1" }))]],
    ["an id that starts with the separator", [USER, assistant(answer("::c1"))]],
    ["a card not yet answered", [USER, assistant(answer("r::c1", { state: "approval-requested" }))]],
    ["a call already run", [USER, assistant(answer("r::c1", { state: "output-available", output: {} }))]],
    ["an answer in a user message", [{ ...USER, parts: [answer("r::c1")] }, assistant({ type: "text", text: "ok" })]],
    ["an answer with a user message after it", [USER, assistant(answer("r::c1")), { ...USER, id: "u2" }]],
    ["an answer on a regenerate", [USER, assistant(answer("r::c1"))], "regenerate-message"],
    ["an assistant message with no parts", [USER, { id: "a1", role: "assistant" }]],
    ["an assistant message and no answer", [USER, assistant({ type: "text", text: "ok" })]],
    ["a user message alone", [USER]],
  ];

  it.each(REQUESTS)("%s: the route reads it as the runtime does", async (_label, messages, trigger) => {
    expect(routeReading(messages, trigger)).toEqual(await runtimeReading(messages, trigger));
  });

  it("the table holds both kinds: requests that resume and requests that start a run", async () => {
    const readings = await Promise.all(REQUESTS.map(([, messages, trigger]) => runtimeReading(messages, trigger)));
    expect(readings.filter((r) => r.does === "resumes").length).toBeGreaterThan(5);
    expect(readings.filter((r) => r.does === "starts a run").length).toBeGreaterThan(10);
    expect(readings.some((r) => r.does === "refuses")).toBe(false);
  });

  /* A part the runtime cannot read stops it before it resumes or starts
   * anything, so no model is called whatever the route calls the request. */
  const UNREADABLE: Array<[string, unknown[]]> = [
    ["a part whose type is not text", [USER, assistant(answer("r::c1", { type: 7 }))]],
    ["a part with no type", [USER, assistant(answer("r::c1", { type: undefined }))]],
    ["a part that is nothing", [USER, assistant(null)]],
    ["an answered tool part with no approval", [USER, assistant(answer("r::c1", { approval: undefined }))]],
    ["an answered tool part whose approval id is not text", [USER, assistant(answer("r::c1", { approval: { id: 7 } }))]],
    ["an unreadable part after a good answer", [USER, assistant(answer("r::c1"), answer("r::c2", { type: 7 }))]],
  ];

  it.each(UNREADABLE)("%s: the runtime refuses the request, and the route's reader does not throw", async (_label, messages) => {
    expect(await runtimeReading(messages)).toEqual({ does: "refuses" });
    expect(() => answersToResume(messages, "submit-message")).not.toThrow();
    expect(() => findApprovalAnswers(messages)).not.toThrow();
  });

  /* The route hands the runtime an answer leg's messages with the answers an
   * earlier request already handed on taken out, when a new one is beside
   * them. What the runtime then does is read here, on the runtime. */
  describe("an answer already handed on is not handed on again beside a new one", () => {
    const handedOn = (...ids: string[]) => (id: string) => ids.includes(id);
    const SUBMIT = "submit-message";

    it("the runtime is asked to resume only the call whose answer is new", async () => {
      const messages = [USER, assistant(answer("r::c1"), answer("r::c2"))];
      expect(await runtimeReading(messages)).toEqual({ does: "resumes", calls: ["r::c1", "r::c2"] });
      const handed = withoutHandedOnAnswers(messages, SUBMIT, handedOn("r::c1"));
      expect(await runtimeReading(handed)).toEqual({ does: "resumes", calls: ["r::c2"] });
    });

    it("an answer that says no is taken out the same way", async () => {
      const messages = [USER, assistant(answer("r::c1", { approval: { id: "r::c1", approved: false } }), answer("r::c2"))];
      expect(await runtimeReading(withoutHandedOnAnswers(messages, SUBMIT, handedOn("r::c1")))).toEqual({ does: "resumes", calls: ["r::c2"] });
    });

    it("one in an earlier message is taken out too", async () => {
      const messages = [USER, assistant(answer("r1::c1")), { ...USER, id: "u2" }, { ...assistant(answer("r2::c2")), id: "a2" }];
      expect(await runtimeReading(withoutHandedOnAnswers(messages, SUBMIT, handedOn("r1::c1")))).toEqual({ does: "resumes", calls: ["r2::c2"] });
    });

    it("with nothing handed on before, the messages are the request's own", () => {
      const messages = [USER, assistant(answer("r::c1"), answer("r::c2"))];
      expect(withoutHandedOnAnswers(messages, SUBMIT, handedOn())).toBe(messages);
    });

    it("with every answer handed on before, they are the request's own too: the request stays an answer, never a new turn", async () => {
      const messages = [USER, assistant(answer("r::c1"), answer("r::c2"))];
      const handed = withoutHandedOnAnswers(messages, SUBMIT, handedOn("r::c1", "r::c2"));
      expect(handed).toBe(messages);
      expect(await runtimeReading(handed)).toEqual({ does: "resumes", calls: ["r::c1", "r::c2"] });
    });

    it("a request that is not an answer leg is left alone", () => {
      const fresh = [USER, assistant(answer("r::c1")), { ...USER, id: "u2" }];
      expect(withoutHandedOnAnswers(fresh, SUBMIT, handedOn("r::c1"))).toBe(fresh);
      const regenerate = [USER, assistant(answer("r::c1"), answer("r::c2"))];
      expect(withoutHandedOnAnswers(regenerate, "regenerate-message", handedOn("r::c1"))).toBe(regenerate);
    });

    it("the request's own messages are not changed, and nothing but the answered state is", () => {
      const first = answer("r::c1");
      const second = answer("r::c2");
      const messages = [USER, assistant(first, second, { type: "text", text: "ok" })];
      const before = JSON.stringify(messages);
      const handed = withoutHandedOnAnswers(messages, SUBMIT, handedOn("r::c1")) as Array<{ parts?: unknown[] }>;
      expect(JSON.stringify(messages)).toBe(before);
      expect(handed[0]).toBe(USER);
      expect(handed[1]!.parts).toEqual([{ ...first, state: "input-available" }, second, { type: "text", text: "ok" }]);
    });

    /* Whatever was handed on before, the runtime does no more with what it
     * is handed than it would with the request, and a request it would
     * resume is never turned into one that starts a run. */
    it.each(REQUESTS)("%s: taking answers out never adds a resume and never starts a run", async (_label, messages, trigger) => {
      const original = await runtimeReading(messages, trigger);
      const ids = [...new Set(findApprovalAnswers(messages).map((a) => a.approvalId))];
      for (const before of [...ids.map((id) => [id]), ids]) {
        const reading = await runtimeReading(withoutHandedOnAnswers(messages, trigger ?? SUBMIT, handedOn(...before)), trigger);
        expect(reading.does, before.join(" ")).toBe(original.does);
        if (reading.does === "resumes" && original.does === "resumes") {
          for (const call of reading.calls) expect(original.calls).toContain(call);
        }
      }
    });

    it.each(UNREADABLE)("%s: is handed on as it came", async (_label, messages) => {
      expect(() => withoutHandedOnAnswers(messages, SUBMIT, () => true)).not.toThrow();
      expect(await runtimeReading(withoutHandedOnAnswers(messages, SUBMIT, handedOn("r::c1")))).toEqual({ does: "refuses" });
    });
  });

  /* The route takes, approves, and hands on only the answers on a request's
   * last message. The runtime reads an answer wherever it sits, so the
   * route's reading is held equal to the runtime's on the messages as the
   * route hands them: with every answer that is not on the last message
   * taken out. */
  describe("a request answers the cards of its last message", () => {
    const SUBMIT = "submit-message";
    const U2 = { ...USER, id: "u2" };
    const later = (...parts: unknown[]) => ({ id: "a2", role: "assistant", parts });
    const no = (id: string) => answer(id, { approval: { id, approved: false } });
    /** The calls a request answers, as the route reads them. */
    const givenNow = (messages: unknown[], trigger?: string) => [
      ...new Set(answersGivenNow(messages, trigger ?? SUBMIT).map((a) => `${a.runId}::${a.toolCallId}`)),
    ];
    /** The messages as the route hands them when it took every answer the
     * request gives. */
    const handed = (messages: unknown[], trigger?: string) => {
      const now = answersGivenNow(messages, trigger ?? SUBMIT).map((a) => a.approvalId);
      return withoutHandedOnAnswers(messages, trigger ?? SUBMIT, (id) => !now.includes(id));
    };

    const ACROSS_MESSAGES: Array<[string, unknown[], string[]]> = [
      ["an answer on an earlier message beside one on the last", [USER, assistant(answer("r1::c1")), U2, later(answer("r2::c2"))], ["r2::c2"]],
      ["an earlier answer that names the same run", [USER, assistant(answer("r::c1")), U2, later(answer("r::c2"))], ["r::c2"]],
      ["an earlier answer that says no", [USER, assistant(no("r1::c1")), U2, later(answer("r2::c2"))], ["r2::c2"]],
      ["several earlier answers on several messages", [USER, assistant(answer("r1::c1"), no("r1::c2")), U2, { ...later(answer("r2::c3")), id: "a1b" }, { ...USER, id: "u3" }, later(answer("r3::c4"))], ["r3::c4"]],
      ["two answers on the last message and one earlier", [USER, assistant(answer("r1::c1")), U2, later(answer("r2::c2"), no("r2::c3"))], ["r2::c2", "r2::c3"]],
      ["an earlier answer with no message of the person's between", [USER, assistant(answer("r1::c1")), later(answer("r2::c2"))], ["r2::c2"]],
      ["the same answer on an earlier message and on the last", [USER, assistant(answer("r::c1")), U2, later(answer("r::c1"))], ["r::c1"]],
    ];

    it.each(ACROSS_MESSAGES)("%s: handed on, the runtime resumes the calls answered on the last message and no other", async (_label, messages, calls) => {
      expect(givenNow(messages)).toEqual(calls);
      expect(await runtimeReading(handed(messages))).toEqual({ does: "resumes", calls });
    });

    it("the control: as posted, the runtime's reader reads the answers on every message", async () => {
      const [, messages] = ACROSS_MESSAGES[0]!;
      expect(await runtimeReading(messages)).toEqual({ does: "resumes", calls: ["r1::c1", "r2::c2"] });
    });

    /** The requests of the table above that give an answer. */
    const GIVING = REQUESTS.filter(([, messages, trigger]) => answersGivenNow(messages, trigger ?? SUBMIT).length > 0);

    it.each(GIVING)("%s: what the route hands the runtime, the runtime reads as the route does", async (_label, messages, trigger) => {
      expect(await runtimeReading(handed(messages, trigger), trigger)).toEqual({ does: "resumes", calls: givenNow(messages, trigger) });
    });

    it("the table holds requests that give an answer, and every one that gives none is no answer leg or answers only earlier messages", () => {
      expect(GIVING.length).toBeGreaterThan(5);
      for (const [label, messages, trigger] of REQUESTS.filter((request) => !GIVING.includes(request))) {
        const last = (messages as unknown[])[(messages as unknown[]).length - 1];
        expect(answersToResume([USER, last], trigger ?? SUBMIT), label).toEqual([]);
      }
    });

    it("answers on earlier messages alone are an answer leg that gives nothing: the route hands the runtime nothing for it", async () => {
      const messages = [USER, assistant(answer("r::c1")), later({ type: "text", text: "ok" })];
      expect(await runtimeReading(messages)).toEqual({ does: "resumes", calls: ["r::c1"] });
      expect(answersToResume(messages, SUBMIT)).toHaveLength(1);
      expect(answersGivenNow(messages, SUBMIT)).toEqual([]);
    });

    it("gives nothing on a request that is not an answer leg, and nothing the runtime does not act on", () => {
      expect(answersGivenNow([USER, assistant(answer("r::c1")), U2], SUBMIT)).toEqual([]);
      expect(answersGivenNow([USER, assistant(answer("r::c1"))], "regenerate-message")).toEqual([]);
      expect(givenNow([USER, assistant(answer("r::c1", { toolCallId: "c9" }), answer("r::c2"), answer("r::c3", { type: "text" }))])).toEqual(["r::c2"]);
      for (const hostile of [null, undefined, "string", 7, {}, [], [null], [{ parts: null }], [[]]]) {
        expect(answersGivenNow(hostile, SUBMIT)).toEqual([]);
      }
    });

    it("is never more than the runtime would act on", () => {
      for (const [label, messages, trigger] of [...REQUESTS, ...ACROSS_MESSAGES.map(([name, body]) => [name, body, undefined] as const)]) {
        const acted = answersToResume(messages, trigger ?? SUBMIT).map((a) => a.approvalId);
        for (const given of answersGivenNow(messages, trigger ?? SUBMIT)) expect(acted, label).toContain(given.approvalId);
      }
    });
  });

  describe("the calls an answer leg declines on its last message", () => {
    const no = (id: string, over: Record<string, unknown> = {}) => answer(id, { approval: { id, approved: false }, ...over });

    it("names each declined call once, and no approved one", () => {
      expect(declinedOnLastMessage([USER, assistant(no("r::c1"), answer("r::c2"), no("r::c3"), no("r::c3"))], "submit-message")).toEqual(["c1", "c3"]);
      expect(declinedOnLastMessage([USER, assistant(answer("r::c1"))], "submit-message")).toEqual([]);
    });

    it("only an explicit yes is not a decline", () => {
      for (const approved of ["yes", 1, null, undefined]) {
        expect(declinedOnLastMessage([USER, assistant(answer("r::c1", { approval: { id: "r::c1", approved } }))], "submit-message")).toEqual(["c1"]);
      }
    });

    it("reads the last message only: that is the one the page applies a chunk to", () => {
      const messages = [USER, assistant(no("r1::c1")), { ...USER, id: "u2" }, { ...assistant(answer("r2::c2")), id: "a2" }];
      expect(declinedOnLastMessage(messages, "submit-message")).toEqual([]);
    });

    it("names nothing on a request that is not an answer leg, and nothing the runtime does not act on", () => {
      expect(declinedOnLastMessage([USER, assistant(no("r::c1")), { ...USER, id: "u2" }], "submit-message")).toEqual([]);
      expect(declinedOnLastMessage([USER, assistant(no("r::c1"))], "regenerate-message")).toEqual([]);
      expect(declinedOnLastMessage([USER, assistant(no("r::c1", { toolCallId: "c9" }), answer("r::c2"))], "submit-message")).toEqual([]);
      expect(declinedOnLastMessage([USER, assistant(no("r::c1", { type: "text" }), answer("r::c2"))], "submit-message")).toEqual([]);
      expect(declinedOnLastMessage([USER], "submit-message")).toEqual([]);
    });
  });
});

describe("how long an approval id may be", () => {
  it("leaves room for every id this process issues", () => {
    // A run id is always this long: 22 of nonce, the separator, 43 of tag.
    for (let i = 0; i < 20; i++) expect(mintRunId(`user-${i}`)).toHaveLength(66);
    // With the join and a tool call id several times longer than a
    // provider's, an approval id is still well inside the limit.
    const generous = `${mintRunId("user-1")}::${"c".repeat(120)}`;
    expect(generous.length).toBeLessThan(MAX_APPROVAL_ID_LENGTH);
    expect(MAX_APPROVAL_ID_LENGTH).toBe(256);
  });

  it("an id over the limit is still found, so the route's gate is what refuses it", () => {
    const id = `${mintRunId("user-1")}::${"c".repeat(MAX_APPROVAL_ID_LENGTH)}`;
    const found = findApprovalAnswers([
      { role: "assistant", parts: [{ state: "approval-responded", toolCallId: "c1", approval: { id, approved: true } }] },
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]!.approvalId).toBe(id);
    expect(found[0]!.approvalId.length).toBeGreaterThan(MAX_APPROVAL_ID_LENGTH);
  });
});

describe("thread ids", () => {
  it("sends the same conversation id to different threads for different users", () => {
    // The whole point: a client picks the conversation id, so it must not be
    // able to name someone else's conversation.
    expect(deriveThreadId("user-a", "chat-1")).not.toBe(deriveThreadId("user-b", "chat-1"));
  });

  it("is stable, so a returning user finds the same conversation", () => {
    expect(deriveThreadId("user-a", "chat-1")).toBe(deriveThreadId("user-a", "chat-1"));
    expect(deriveThreadId("user-a", "chat-1")).not.toBe(deriveThreadId("user-a", "chat-2"));
  });

  it("produces a usable id even when the client sends none", () => {
    expect(deriveThreadId("user-a", "")).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });
});
