import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { InMemoryStore } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";
import { MockLanguageModelV3 } from "ai/test";
import { Chat } from "@ai-sdk/react";
import { DefaultChatTransport, lastAssistantMessageIsCompleteWithApprovalResponses } from "ai";

/**
 * A step that holds several calls needing the person's yes.
 *
 * The whole path, with nothing of ours stubbed: the chat route, the agent
 * runtime, the tools held to the approvals a request verified, and on the
 * page's side the SDK's own chat object with the page's automatic-send rule
 * (`approval-answers.ts`). The model is scripted, so no provider is called.
 *
 * The runtime asks about such calls one after another, so the person sees
 * one card, answers it, and then sees the next. Each test reads what
 * happened where it happened: the tool's own record of the calls that
 * reached it.
 */

const USER = "user-gated-step";

const getSessionUserId = vi.fn();
vi.mock("@/lib/session", () => ({ getSessionUserId: () => getSessionUserId() }));
vi.mock("@datatorag-mcp/config", () => ({
  getEnv: () => ({ ANTHROPIC_API_KEY: "test-key", PLAYGROUND_MODEL: "claude-haiku-4-5", PLAYGROUND_MESSAGE_CAP: 100 }),
}));
vi.mock("@/lib/db", () => {
  const chain = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ plan: "free" }] }) }) }) };
  return { db: chain, getDb: () => chain };
});
const claimAgentRun = vi.fn(async (..._args: unknown[]) => ({ ok: true, used: 1, remaining: 24 }));
vi.mock("@/gateway/usage/period", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/usage/period")>()),
  claimAgentRun: (...args: unknown[]) => claimAgentRun(...args),
  refundAgentRun: async () => {},
}));
vi.mock("@/gateway/track", () => ({
  trackPlaygroundMessage: async () => {},
  trackPlaygroundToolCall: async () => {},
  trackPlaygroundCapHit: async () => {},
  trackAgentRun: vi.fn(),
  trackToolCall: vi.fn(),
  trackPlaygroundConfirm: async () => {},
  trackPlaygroundRunEnded: async () => {},
}));
const getMastra = vi.fn();
vi.mock("@/mastra", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/mastra")>()),
  getMastra: () => getMastra(),
}));
/** The most answers one request may carry. The real number everywhere but in
 * the tests that set a small one, so that a real step reaches it. */
const answerBound = vi.hoisted(() => ({ value: undefined as number | undefined }));
/** The most answers one request may carry that the record has not seen,
 * held the same way. */
const newAnswerBound = vi.hoisted(() => ({ value: undefined as number | undefined }));
vi.mock("@/gateway/playground/run-ownership", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/gateway/playground/run-ownership")>();
  return {
    ...real,
    get MAX_APPROVAL_ANSWERS() {
      return answerBound.value ?? real.MAX_APPROVAL_ANSWERS;
    },
    get MAX_NEW_APPROVAL_ANSWERS() {
      return newAnswerBound.value ?? real.MAX_NEW_APPROVAL_ANSWERS;
    },
  };
});
/** How long a chat run may take. The real limit everywhere but in the test
 * that sets a short one, so that a run passes it while a call is running. */
const runTimeLimit = vi.hoisted(() => ({ value: undefined as number | undefined }));
vi.mock("@/mastra/run-timeout", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/mastra/run-timeout")>();
  return {
    ...real,
    get CHAT_RUN_TIMEOUT_MS() {
      return runTimeLimit.value ?? real.CHAT_RUN_TIMEOUT_MS;
    },
  };
});

import { ALREADY_DISPATCHED_CALL_MESSAGE, UNAPPROVED_CALL_MESSAGE, approvedCallsOnly, wrapMcpTools } from "@/mastra/mcp/client";
import { RUN_ID_HEADER, THREAD_ID_HEADER, TOO_MANY_ANSWERS_ERROR } from "@/gateway/playground/quota-headers";
import { replayThread } from "@/gateway/playground/replay";
import {
  approvalAnswered, MAX_ANSWERS_PER_USER, MAX_ANSWER_REQUESTS_IN_FLIGHT, resetRunRegistry, RUN_REGISTRY_TTL_MS, takeApproval, wasApprovalAnswered,
} from "@/gateway/playground/run-registry";
import { MAX_NEW_APPROVAL_ANSWERS } from "@/gateway/playground/run-ownership";
import { approvalAnswerSender } from "@/app/dashboard/approval-answers";
import { POST } from "./route";

const WRITE = "gws-mcp__docs_create";
const READ = "gws-mcp__gmail_search";

type Call = { id: string; tool: string; args: Record<string, unknown> };
type Chunk = Record<string, unknown>;
type Part = { type: string; state?: string; toolCallId?: string; text?: string; approval?: { id: string; approved?: boolean } };
type Message = { id: string; role: string; parts: Part[] };
type Rule = "the page's" | "the SDK's";

afterEach(() => {
  vi.clearAllMocks();
  resetRunRegistry();
});

/** What the model was handed, one line a part. */
function promptShape(prompt: unknown): string[] {
  if (!Array.isArray(prompt)) return [];
  return (prompt as Array<{ role: string; content: unknown }>).flatMap((message) =>
    Array.isArray(message.content)
      ? (message.content as Array<Record<string, unknown>>).map((part) =>
          part.type === "text"
            ? `${message.role} text: ${String(part.text)}`
            : part.type === "tool-call" || part.type === "tool-result"
              ? `${message.role} ${part.type}: ${String(part.toolCallId)}`
              : `${message.role} ${String(part.type)}`
        )
      : [`${message.role} text: ${String(message.content)}`]
  );
}

/**
 * The route and the runtime, and pages opened on them.
 *
 * `script` is what the model answers, in order: a list of calls is one step
 * holding them all; null, and anything past the end, is words. One model
 * for the whole test, so a run that goes on after its calls reaches its
 * closing words.
 *
 * `work` is what a call does once it has reached the tool, before it
 * answers: nothing, unless a test keeps a call running.
 *
 * `user` is the person signed in: a describe with many requests of its own
 * names one of its own, since requests are limited for each user.
 */
function setup(script: Array<Call[] | null>, rule: Rule = "the page's", work: () => Promise<void> = async () => {}, user: string = USER) {
  const executed: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const refused: string[] = [];
  const prompts: string[][] = [];
  const wrapped = wrapMcpTools(
    [
      { name: WRITE, description: "write", inputSchema: { type: "object", properties: {} } },
      { name: READ, description: "read", inputSchema: { type: "object", properties: {} } },
    ],
    async (name, args) => {
      executed.push({ tool: name, args });
      await work();
      return { content: [{ type: "text", text: `done ${String(args.title ?? args.query)}` }] };
    }
  );
  // As the production resolver holds them.
  const tools = approvedCallsOnly(wrapped, (name) => refused.push(name));

  let answers = 0;
  const model = new MockLanguageModelV3({
    doStream: async (options: { prompt?: unknown }) => {
      const calls = script[answers] ?? null;
      answers += 1;
      prompts.push(promptShape(options.prompt));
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
    tools: () => tools as never,
    memory: new Memory({ storage, options: { lastMessages: 20 } }),
  });
  getMastra.mockReturnValue(new Mastra({ storage, agents: { "datatorag-playground": agent }, logger: false }));
  getSessionUserId.mockResolvedValue(user);

  /** Every request any page made, in order. */
  const posts: Array<{ body: { messages: Message[]; trigger?: string }; status: number; runId: string | null; threadId: string | null; chunks: Chunk[] }> = [];

  /**
   * A page: the SDK's chat object, its default transport pointed at the
   * route, and an automatic-send rule. `seed` opens it on a conversation
   * that already exists, as the page does with a stored one.
   */
  function openPage(pageRule: Rule, seed?: { id: string; messages: Message[] }) {
    let inFlight = 0;
    /** How many of the page's next posts never reach the server. */
    let toLose = 0;
    const transport = new DefaultChatTransport({
      api: "http://localhost/api/playground/chat",
      fetch: (async (url: string, init: { body: string }) => {
        inFlight += 1;
        try {
          if (toLose > 0) {
            toLose -= 1;
            throw new TypeError("the request did not arrive");
          }
          const res = await POST(new NextRequest(url, { method: "POST", headers: { "content-type": "application/json" }, body: init.body }));
          const text = await res.text();
          posts.push({
            body: JSON.parse(init.body),
            status: res.status,
            runId: res.headers.get(RUN_ID_HEADER),
            threadId: res.headers.get(THREAD_ID_HEADER),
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
      sendAutomaticallyWhen: pageRule === "the page's" ? sender.shouldSend : lastAssistantMessageIsCompleteWithApprovalResponses,
      ...(seed ? { id: seed.id, messages: seed.messages as never } : {}),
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
    return {
      chat,
      settle,
      /** The person sends a message. */
      async say(text: string) {
        await chat.sendMessage({ text });
        await settle();
      },
      /** The person presses Try again. */
      async tryAgain() {
        await chat.regenerate();
        await settle();
      },
      /** The calls whose card is waiting for an answer. */
      cards: () => toolParts().filter((part) => part.state === "approval-requested").map((part) => part.toolCallId),
      /** Each call in the last message and the state the page holds it in. */
      calls: () => Object.fromEntries(toolParts().map((part) => [part.toolCallId, part.state])),
      text: () => lastParts().filter((part) => part.type === "text").map((part) => part.text).join(""),
      /** The person presses Approve or Deny on one call's card, as the
       * page's handler does: the answer is noted as given here, then
       * recorded. */
      async answer(toolCallId: string, approved: boolean) {
        const card = toolParts().find((part) => part.toolCallId === toolCallId && part.state === "approval-requested");
        if (!card?.approval) throw new Error(`no card is waiting for ${toolCallId}`);
        sender.given(card.approval.id);
        await chat.addToolApprovalResponse({ id: card.approval.id, approved });
        await settle();
      },
      /** The person presses Approve the moment the page takes a press on
       * the call's card: the card shows and no response is streaming. The
       * page is not left to come to rest first. */
      async approveAsSoonAsShown(toolCallId: string) {
        const deadline = Date.now() + 20_000;
        const waiting = () =>
          chat.status === "submitted" || chat.status === "streaming"
            ? undefined
            : toolParts().find((part) => part.toolCallId === toolCallId && part.state === "approval-requested");
        while (!waiting() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 1));
        const card = waiting();
        if (!card?.approval) throw new Error(`no card showed for ${toolCallId}`);
        sender.given(card.approval.id);
        void chat.addToolApprovalResponse({ id: card.approval.id, approved: true });
      },
      /** The page's next posts, this many, never reach the server. */
      losePosts(count: number) {
        toLose = count;
      },
    };
  }

  /** The conversation as it is stored, converted the way the page is handed
   * it when it is opened again. */
  async function storedThread(threadId: string): Promise<Message[]> {
    const memory = (await storage.getStore("memory")) as unknown as {
      listMessages: (args: object) => Promise<{ messages: Array<{ id: string; role: string; content: unknown }> }>;
    };
    const { messages } = await memory.listMessages({ threadId, resourceId: user, perPage: false });
    return replayThread(messages) as Message[];
  }

  const page = openPage(rule);
  return { page, chat: page.chat, openPage, storedThread, posts, executed, refused, prompts, storage };
}

const write = (id: string, title: string): Call => ({ id, tool: WRITE, args: { title } });
const ran = (title: string) => ({ tool: WRITE, args: { title } });
const TWO = [write("call-1", "first"), write("call-2", "second")];
/** The lines of a prompt that are a tool call or its result. */
const callLines = (prompt: string[]) => prompt.filter((line) => line.includes("tool-call") || line.includes("tool-result"));

describe("a step holding several calls that each need a yes", () => {
  it("two calls, both approved: one card after the other, each runs once with its own arguments, and the answer goes on", async () => {
    const { page, posts, executed, refused, prompts } = setup([TWO]);

    await page.say("create two documents");
    // The runtime asks about the first. The second waits its turn.
    expect(page.cards()).toEqual(["call-1"]);
    expect(executed).toEqual([]);

    await page.answer("call-1", true);
    expect(executed).toEqual([ran("first")]);
    // Now it asks about the second.
    expect(page.cards()).toEqual(["call-2"]);

    await page.answer("call-2", true);
    expect(executed).toEqual([ran("first"), ran("second")]);
    expect(page.cards()).toEqual([]);
    expect(page.calls()).toEqual({ "call-1": "output-available", "call-2": "output-available" });
    // The answer goes on to its closing words, on a second call to the model
    // that holds both results.
    expect(page.text()).toBe("words 2");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.filter((line) => line.includes("tool-result"))).toEqual(["tool tool-result: call-1", "tool tool-result: call-2"]);
    // Nothing was refused, and each answer was posted once.
    expect(refused).toEqual([]);
    expect(posts.map((post) => post.status)).toEqual([200, 200, 200]);
    // One run, counted once.
    expect(claimAgentRun).toHaveBeenCalledTimes(1);
  });

  it("the first approved and the second declined: the first runs once, the second never", async () => {
    const { page, posts, executed, refused, prompts } = setup([TWO]);
    await page.say("create two documents");
    await page.answer("call-1", true);
    expect(page.cards()).toEqual(["call-2"]);
    await page.answer("call-2", false);

    expect(executed).toEqual([ran("first")]);
    expect(refused).toEqual([]);
    expect(page.cards()).toEqual([]);
    expect(page.calls()).toEqual({ "call-1": "output-available", "call-2": "output-denied" });
    expect(page.text()).toBe("words 2");
    expect(posts.map((post) => post.status)).toEqual([200, 200, 200]);
    // The model is told what became of each call.
    expect(prompts[1]!.filter((line) => line.includes("tool-result"))).toEqual(["tool tool-result: call-1", "tool tool-result: call-2"]);
  });

  it("the first declined and the second approved: the second runs once, the first never", async () => {
    const { page, posts, executed, refused } = setup([TWO]);
    await page.say("create two documents");
    await page.answer("call-1", false);
    expect(executed).toEqual([]);
    // Declining the first does not end the step: the second is still asked
    // about, and the first already reads as declined.
    expect(page.cards()).toEqual(["call-2"]);
    expect(page.calls()).toEqual({ "call-1": "output-denied", "call-2": "approval-requested" });
    await page.answer("call-2", true);

    expect(executed).toEqual([ran("second")]);
    expect(refused).toEqual([]);
    expect(page.cards()).toEqual([]);
    expect(page.calls()).toEqual({ "call-1": "output-denied", "call-2": "output-available" });
    expect(page.text()).toBe("words 2");
    expect(posts.map((post) => post.status)).toEqual([200, 200, 200]);
  });

  it("both declined: nothing runs, and the answer still goes on", async () => {
    const { page, executed, refused } = setup([TWO]);
    await page.say("create two documents");
    await page.answer("call-1", false);
    await page.answer("call-2", false);

    expect(executed).toEqual([]);
    expect(refused).toEqual([]);
    expect(page.calls()).toEqual({ "call-1": "output-denied", "call-2": "output-denied" });
    expect(page.text()).toBe("words 2");
  });

  it("three calls: three cards, one after another, and each call runs once", async () => {
    const { page, posts, executed, refused } = setup([[write("call-1", "first"), write("call-2", "second"), write("call-3", "third")]]);
    await page.say("create three documents");
    expect(page.cards()).toEqual(["call-1"]);
    const answering = Date.now();
    await page.answer("call-1", true);
    expect(page.cards()).toEqual(["call-2"]);
    await page.answer("call-2", true);
    expect(page.cards()).toEqual(["call-3"]);
    expect(executed).toEqual([ran("first"), ran("second")]);
    await page.answer("call-3", true);

    expect(executed).toEqual([ran("first"), ran("second"), ran("third")]);
    expect(refused).toEqual([]);
    expect(page.calls()).toEqual({ "call-1": "output-available", "call-2": "output-available", "call-3": "output-available" });
    expect(page.text()).toBe("words 2");
    // One post for the message and one for each answer.
    expect(posts).toHaveLength(4);
    // An answer the runtime was already handed is not handed to it again.
    // The runtime waits two seconds on each one it is: six here, were all
    // three answers handed on every time.
    expect(Date.now() - answering).toBeLessThan(4000);
  });

  it("a call that needs a yes and a read in one step: the read needs no card, and both run once", async () => {
    const read: Call = { id: "call-2", tool: READ, args: { query: "is:unread" } };
    const { page, posts, executed, refused } = setup([[write("call-1", "first"), read]]);
    await page.say("create a document and look at my mail");
    // Only the write is asked about.
    expect(page.cards()).toEqual(["call-1"]);
    expect(executed.filter((call) => call.tool === WRITE)).toEqual([]);
    await page.answer("call-1", true);

    expect(page.cards()).toEqual([]);
    expect([...executed].sort((a, b) => a.tool.localeCompare(b.tool))).toEqual([ran("first"), { tool: READ, args: { query: "is:unread" } }]);
    expect(refused).toEqual([]);
    expect(page.calls()).toEqual({ "call-1": "output-available", "call-2": "output-available" });
    expect(page.text()).toBe("words 2");
    expect(posts).toHaveLength(2);
  });

  it("a read and then a call that needs a yes: the same, in the other order", async () => {
    const read: Call = { id: "call-1", tool: READ, args: { query: "is:unread" } };
    const { page, executed, refused } = setup([[read, write("call-2", "second")]]);
    await page.say("look at my mail and create a document");
    expect(page.cards()).toEqual(["call-2"]);
    await page.answer("call-2", true);

    expect([...executed].sort((a, b) => a.tool.localeCompare(b.tool))).toEqual([ran("second"), { tool: READ, args: { query: "is:unread" } }]);
    expect(refused).toEqual([]);
    expect(page.calls()).toEqual({ "call-1": "output-available", "call-2": "output-available" });
    expect(page.text()).toBe("words 2");
  });

  it("two steps in one answer, each with its own two calls: every call is asked about and runs once", async () => {
    const { page, executed, refused } = setup([TWO, [write("call-3", "third"), write("call-4", "fourth")]]);
    await page.say("create four documents");
    for (const id of ["call-1", "call-2", "call-3", "call-4"]) {
      expect(page.cards()).toEqual([id]);
      await page.answer(id, true);
    }
    expect(executed).toEqual([ran("first"), ran("second"), ran("third"), ran("fourth")]);
    expect(refused).toEqual([]);
    expect(page.text()).toBe("words 3");
  });

  /* The control, and the reason the page has a rule of its own. The SDK's
   * stock rule waits until every call in the step is answered or finished.
   * The runtime does not ask about the second call until the first answer
   * reaches it, so under that rule the first answer is never posted. */
  it("under the SDK's stock rule the first answer is never posted, and nothing runs", async () => {
    const { page, posts, executed } = setup([TWO], "the SDK's");
    await page.say("create two documents");
    await page.answer("call-1", true);

    expect(posts).toHaveLength(1);
    expect(executed).toEqual([]);
    expect(page.calls()).toEqual({ "call-1": "approval-responded", "call-2": "input-available" });
  });
});

describe("a declined call", () => {
  it("is said back to the page as declined, and is not posted as an answer again", async () => {
    const { page, posts, executed } = setup([[write("call-1", "first")], null, [write("call-2", "second")]]);
    await page.say("create a document");
    await page.answer("call-1", false);

    expect(posts[1]!.chunks.filter((chunk) => chunk.type === "tool-output-denied")).toEqual([{ type: "tool-output-denied", toolCallId: "call-1" }]);
    expect(page.calls()).toEqual({ "call-1": "output-denied" });
    expect(executed).toEqual([]);

    // A later card in the same conversation is answered on its own: the
    // declined call is no longer an answer on its way anywhere.
    await page.say("create another");
    await page.answer("call-2", true);
    const answered = (post: (typeof posts)[number]) =>
      post.body.messages.flatMap((message) => message.parts).filter((part) => part.state === "approval-responded").map((part) => part.toolCallId);
    expect(answered(posts[posts.length - 1]!)).toEqual(["call-2"]);
    expect(executed).toEqual([ran("second")]);
  });

  it("stays in what the model is given on the next turn, with its result", async () => {
    const { page, prompts, executed } = setup([[write("call-1", "first")]]);
    await page.say("create a document");
    await page.answer("call-1", false);
    await page.say("what did you just do?");

    expect(executed).toEqual([]);
    // The call the person declined, and the result that says so: the model
    // is not left to think it never made the call.
    expect(prompts[prompts.length - 1]).toEqual([
      "system text: test",
      "user text: create a document",
      "assistant tool-call: call-1",
      "tool tool-result: call-1",
      "assistant text: words 2",
      "user text: what did you just do?",
    ]);
  });
});

/* A request carries a bounded number of approval answers, yes and no alike
 * (`MAX_APPROVAL_ANSWERS`). The page posts each answer when it is given. A
 * yes stays on the message as an answer until its step is over, so it is
 * carried again by each later request of the step; a no is said back as
 * declined and is carried once. The bound is set small here, so that a real
 * step reaches it. */
describe("the number of answers one request carries", () => {
  const BOUND = 3;
  beforeEach(() => {
    answerBound.value = BOUND;
  });
  afterEach(() => {
    answerBound.value = undefined;
  });

  type Posts = ReturnType<typeof setup>["posts"];
  /** How many answers each request carried, in the order they were posted. */
  const carried = (posts: Posts) =>
    posts.map((post) => post.body.messages.flatMap((message) => message.parts).filter((part) => part.state === "approval-responded").length);
  const titles = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth"];
  const writes = (count: number, from = 0) => Array.from({ length: count }, (_, i) => write(`call-${from + i + 1}`, titles[from + i]!));

  it("a step with more cards than the bound is not refused while no request carries more than the bound", async () => {
    const five = writes(5);
    const { page, posts, executed, refused } = setup([five]);
    await page.say("create five documents");
    // Yes, no, yes, no, yes.
    for (const [index, call] of five.entries()) {
      expect(page.cards()).toEqual([call.id]);
      await page.answer(call.id, index % 2 === 0);
    }

    expect(posts.map((post) => post.status)).toEqual([200, 200, 200, 200, 200, 200]);
    // The message, then one request an answer: each yes so far, and a no once.
    expect(carried(posts)).toEqual([0, 1, 2, 2, 3, 3]);
    expect(executed).toEqual([ran("first"), ran("third"), ran("fifth")]);
    expect(refused).toEqual([]);
    expect(page.calls()).toEqual({
      "call-1": "output-available",
      "call-2": "output-denied",
      "call-3": "output-available",
      "call-4": "output-denied",
      "call-5": "output-available",
    });
    expect(page.text()).toBe("words 2");
  });

  it("a run with more approved cards than the bound, over several steps: each step starts from none", async () => {
    const { page, posts, executed, refused } = setup([writes(2), writes(2, 2), writes(2, 4)]);
    await page.say("create six documents");
    for (const call of writes(6)) {
      expect(page.cards()).toEqual([call.id]);
      await page.answer(call.id, true);
    }

    expect(posts.every((post) => post.status === 200)).toBe(true);
    expect(carried(posts)).toEqual([0, 1, 2, 1, 2, 1, 2]);
    expect(executed).toEqual(titles.slice(0, 6).map(ran));
    expect(refused).toEqual([]);
    expect(page.text()).toBe("words 4");
  });

  it("a long run with a no at every step is not refused: a declined card is carried once", async () => {
    const steps = writes(8).map((call) => [call]);
    const { page, posts, executed } = setup(steps);
    await page.say("create eight documents, one at a time");
    for (const [call] of steps) {
      expect(page.cards()).toEqual([call!.id]);
      await page.answer(call!.id, false);
    }

    expect(posts.every((post) => post.status === 200)).toBe(true);
    expect(carried(posts)).toEqual([0, 1, 1, 1, 1, 1, 1, 1, 1]);
    expect(executed).toEqual([]);
    expect(Object.values(page.calls())).toEqual(Array.from({ length: 8 }, () => "output-denied"));
    expect(page.text()).toBe("words 9");
  });

  it("one more yes in a step than the bound is refused: the calls already approved ran, and the rest of the step does not", async () => {
    const { page, posts, executed, prompts } = setup([writes(4)]);
    await page.say("create four documents");
    for (const call of writes(4)) await page.answer(call.id, true);

    // The fourth answer makes a request that carries four.
    expect(carried(posts)).toEqual([0, 1, 2, 3, 4]);
    expect(posts.map((post) => post.status)).toEqual([200, 200, 200, 200, 403]);
    expect(executed).toEqual([ran("first"), ran("second"), ran("third")]);
    expect(prompts).toHaveLength(1);
    expect(page.chat.status).toBe("error");
    // The answered cards stay on the page, so a new message carries them
    // too. It answers nothing, so it is not counted: the person is not
    // shut out of the conversation, and nothing more of the old step runs.
    await page.say("go on");
    expect(posts[posts.length - 1]!.status).toBe(200);
    expect(page.chat.status).toBe("ready");
    expect(page.text()).toBe("words 2");
    expect(executed).toHaveLength(3);
  });

  it("a request built by hand with more answers than the bound is refused for the count: nothing kept, nothing handed on, nothing run", async () => {
    const { page, executed, prompts } = setup([[write("call-1", "first")]]);
    await page.say("create a document");
    expect(page.cards()).toEqual(["call-1"]);

    // The waiting card answered yes, beside as many answers for calls that
    // were never made as bring the request to one over the bound.
    const held = JSON.parse(JSON.stringify(page.chat.messages)) as Message[];
    const card = held[1]!.parts.find((part) => part.toolCallId === "call-1")!;
    const approvalId = card.approval!.id;
    const runId = approvalId.slice(0, approvalId.lastIndexOf("::"));
    card.state = "approval-responded";
    card.approval = { id: approvalId, approved: true };
    for (let i = 0; i < BOUND; i++) {
      held[1]!.parts.push({ type: `tool-${WRITE}`, toolCallId: `never-made-${i}`, state: "approval-responded", approval: { id: `${runId}::never-made-${i}`, approved: true } });
    }
    const response = await POST(
      new NextRequest("http://localhost/api/playground/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: page.chat.id, messages: held, trigger: "submit-message" }),
      })
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: TOO_MANY_ANSWERS_ERROR });
    // Nothing ran, no model was called, and no answer was kept as handed on.
    expect(executed).toEqual([]);
    expect(prompts).toHaveLength(1);
    expect(wasApprovalAnswered(approvalId)).toBe(false);

    // The run is where it was: the person's own answer, given on the page,
    // still runs the call, once.
    await page.answer("call-1", true);
    expect(executed).toEqual([ran("first")]);
    expect(page.text()).toBe("words 2");
  });
});

/* The record of answers already handed on is bounded: a user's share of it
 * holds so many, and their oldest makes room for their newest. So the record
 * can forget an answer the page still carries. An answer counts once all the
 * same, because the call it answered is no longer waiting: the forgotten
 * answer is handed to the runtime again, and runs nothing. */
describe("an answer the record has forgotten", () => {
  /** A step of two calls with the first approved and run, the run waiting
   * on the second card, and the first answer dropped from the record by as
   * many newer answers of the same user as a share holds. */
  async function firstAnswerForgotten() {
    const world = setup([TWO]);
    await world.page.say("create two documents");
    await world.page.answer("call-1", true);
    expect(world.executed).toEqual([ran("first")]);
    expect(world.page.cards()).toEqual(["call-2"]);

    const first = (world.page.chat.messages[1]!.parts as Part[]).find((part) => part.toolCallId === "call-1")!;
    expect(first.state).toBe("approval-responded");
    const approvalId = first.approval!.id;
    expect(wasApprovalAnswered(approvalId)).toBe(true);
    for (let i = 0; i < MAX_ANSWERS_PER_USER; i++) approvalAnswered(`another-run::call-${i}`, USER);
    expect(wasApprovalAnswered(approvalId)).toBe(false);
    return { ...world, approvalId };
  }

  it("posted again beside the answer to the second card: each call has run exactly once", async () => {
    const { page, posts, executed, refused } = await firstAnswerForgotten();

    await page.answer("call-2", true);

    // The request carried both answers, and the record knew neither. The
    // runtime looks for the first call, finds it is not waiting, and goes on
    // to the second: the person waits a little longer, and that is all.
    const last = posts[posts.length - 1]!;
    expect(last.status).toBe(200);
    expect(last.body.messages.flatMap((message) => message.parts).filter((part) => part.state === "approval-responded").map((part) => part.toolCallId)).toEqual(["call-1", "call-2"]);
    expect(executed).toEqual([ran("first"), ran("second")]);
    expect(refused).toEqual([]);
    expect(page.calls()).toEqual({ "call-1": "output-available", "call-2": "output-available" });
    expect(page.text()).toBe("words 2");
  });

  it("posted alone while the run waits on the second card: nothing runs", async () => {
    const { page, executed, refused, prompts, approvalId } = await firstAnswerForgotten();

    // The conversation as the page holds it: the first card answered, the
    // second still waiting. Posted by hand, since the page posts nothing
    // while a card is waiting.
    const held = JSON.parse(JSON.stringify(page.chat.messages)) as Message[];
    expect(held[1]!.parts.filter((part) => part.type.startsWith("tool-")).map((part) => part.state)).toEqual(["approval-responded", "approval-requested"]);
    const response = await POST(
      new NextRequest("http://localhost/api/playground/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: page.chat.id, messages: held, trigger: "submit-message" }),
      })
    );
    const text = await response.text();
    const chunks = text
      .split("\n")
      .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
      .map((line) => JSON.parse(line.slice(6)) as Chunk);

    // The runtime finds no call waiting for that answer, and the response
    // is an error and nothing else: no call, no result, no words.
    expect(response.status).toBe(200);
    expect(chunks.map((chunk) => chunk.type)).toEqual(["error"]);
    expect(executed).toEqual([ran("first")]);
    expect(refused).toEqual([]);
    expect(prompts).toHaveLength(1);
    // It is kept as handed on again.
    expect(wasApprovalAnswered(approvalId)).toBe(true);

    // The run is where it was: the second card is answered, and its call
    // runs once.
    await page.answer("call-2", true);
    expect(executed).toEqual([ran("first"), ran("second")]);
    expect(page.text()).toBe("words 2");
  });
});

/* A conversation that was left stalled: the first card answered, that answer
 * never posted, the second call never asked about. That is what the SDK's
 * stock rule leaves, so that is how each of these gets there. */
describe("a conversation left with an answer that was never posted", () => {
  async function stalled(script: Array<Call[] | null>) {
    const world = setup(script, "the SDK's");
    await world.page.say("create two documents");
    await world.page.answer("call-1", true);
    expect(world.posts).toHaveLength(1);
    return world;
  }

  it("a new message starts a new turn: a new run, counted, with the old one left where it was", async () => {
    const { page, posts, executed, prompts } = await stalled([TWO]);
    await page.say("are you there?");

    expect(posts).toHaveLength(2);
    // Not an answer leg: the request ends on the person's message.
    expect(posts[1]!.body.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(posts[1]!.runId).not.toBeNull();
    expect(posts[1]!.runId).not.toBe(posts[0]!.runId);
    expect(claimAgentRun).toHaveBeenCalledTimes(2);
    // The old answer approved nothing, and the old run was not taken up again.
    expect(executed).toEqual([]);
    expect(page.text()).toBe("words 2");
    // The model is given both of the person's messages, and no call without
    // a result.
    expect(prompts[1]).toEqual(["system text: test", "user text: create two documents", "user text: are you there?"]);
  });

  it("Try again starts the turn over, and the old answer still approves nothing", async () => {
    const { page, posts, executed, prompts } = await stalled([TWO]);
    await page.tryAgain();

    expect(posts).toHaveLength(2);
    expect(posts[1]!.body.trigger).toBe("regenerate-message");
    expect(posts[1]!.runId).not.toBe(posts[0]!.runId);
    expect(executed).toEqual([]);
    expect(callLines(prompts[1]!)).toEqual([]);
    expect(page.text()).toBe("words 2");
  });

  it("opened again, it holds nothing to post, and the same request then goes through card by card", async () => {
    const { page, openPage, storedThread, posts, executed, refused, prompts } = await stalled([TWO, [write("call-3", "first"), write("call-4", "second")]]);

    // The stored conversation, as the page is handed it: no card to press
    // and no answer, only what is known of the calls.
    const reopenedWith = await storedThread(posts[0]!.threadId!);
    const states = reopenedWith.flatMap((message) => message.parts).map((part) => part.state ?? part.type);
    expect(states).not.toContain("approval-requested");
    expect(states).not.toContain("approval-responded");

    // Same conversation id, so the same thread, as the page names it.
    const reopened = openPage("the page's", { id: page.chat.id, messages: reopenedWith });
    await reopened.settle();
    expect(posts).toHaveLength(1);
    expect(executed).toEqual([]);

    // The person asks again. The model makes its two calls again, and this
    // time each is asked about and runs.
    await reopened.say("please create them");
    expect(posts[1]!.runId).not.toBe(posts[0]!.runId);
    expect(callLines(prompts[1]!)).toEqual([]);
    expect(reopened.cards()).toEqual(["call-3"]);
    await reopened.answer("call-3", true);
    expect(reopened.cards()).toEqual(["call-4"]);
    await reopened.answer("call-4", true);

    expect(executed).toEqual([ran("first"), ran("second")]);
    expect(refused).toEqual([]);
    expect(reopened.text()).toBe("words 3");
  });

  it("an answered card the page did not see answered is never posted, whatever else is pressed", async () => {
    const { page, openPage, posts, executed } = await stalled([TWO]);

    // The page's own rule, opened on the very messages the stalled page
    // holds: the answered first card and the second call beside it.
    const held = JSON.parse(JSON.stringify(page.chat.messages)) as Message[];
    expect(held[1]!.parts.filter((part) => part.type.startsWith("tool-")).map((part) => part.state)).toEqual(["approval-responded", "input-available"]);
    const reopened = openPage("the page's", { id: page.chat.id, messages: held });
    await reopened.settle();

    expect(posts).toHaveLength(1);
    expect(executed).toEqual([]);
  });
});

/* An approval answer is taken by the first request that carries it. Here
 * one waiting card is held by several pages at once, and answered on all of
 * them at the same moment. */
describe("an approval carried by several requests at once", () => {
  for (const pages of [2, 3]) {
    it(`an approval carried by ${pages} requests at once approves one call`, async () => {
      const { page, openPage, posts, executed, refused, prompts } = setup([[write("call-1", "first")]]);
      await page.say("create a document");
      expect(page.cards()).toEqual(["call-1"]);
      const others = Array.from({ length: pages - 1 }, () =>
        openPage("the page's", { id: page.chat.id, messages: JSON.parse(JSON.stringify(page.chat.messages)) as Message[] })
      );
      for (const other of others) await other.settle();
      const all = [page, ...others];
      expect(all.map((each) => each.cards())).toEqual(all.map(() => ["call-1"]));

      await Promise.all(all.map((each) => each.answer("call-1", true)));

      // One request took the answer, and its call ran.
      expect(executed).toEqual([ran("first")]);
      expect(refused).toEqual([]);
      // Every other request was answered by the route, and the runtime was
      // handed nothing of it.
      expect(posts.map((post) => post.status).sort()).toEqual([200, 200, ...Array.from({ length: pages - 1 }, () => 409)]);
      expect(prompts).toHaveLength(2);
      // Every page has come to rest, with no card left to press: the one
      // whose request took the answer with its result and the closing words,
      // each other with an error on the answer it gave.
      expect(all.map((each) => each.chat.status).sort()).toEqual([...Array.from({ length: pages - 1 }, () => "error"), "ready"]);
      expect(all.flatMap((each) => each.cards())).toEqual([]);
      expect(all.filter((each) => each.text() === "words 2")).toHaveLength(1);
      // The answer is spent.
      const card = (page.chat.messages[1]!.parts as Part[]).find((part) => part.toolCallId === "call-1")!;
      expect(wasApprovalAnswered(card.approval!.id)).toBe(true);
    });
  }

  it("handed to the runtime, an answer stays taken when its resume then fails: nothing runs, carried again it approves nothing, and a new card is answered cleanly", async () => {
    const { page, posts, executed, refused, prompts, storage } = setup([[write("call-1", "first")], [write("call-2", "second")]]);
    await page.say("create a document");
    // The store fails the runtime's next read of a waiting run, once.
    const workflows = (await storage.getStore("workflows")) as unknown as { loadWorkflowSnapshot: (args: unknown) => Promise<unknown> };
    const read = workflows.loadWorkflowSnapshot.bind(workflows);
    let failed = false;
    workflows.loadWorkflowSnapshot = async (args: unknown) => {
      if (failed) return read(args);
      failed = true;
      throw new Error("the store did not answer");
    };
    await page.answer("call-1", true);

    // The person sees an error on that answer, and the card stays answered.
    expect(posts[1]!.chunks.map((chunk) => chunk.type)).toEqual(["error"]);
    expect(page.chat.status).toBe("error");
    expect(executed).toEqual([]);
    const card = (page.chat.messages[1]!.parts as Part[]).find((part) => part.toolCallId === "call-1")!;
    expect(wasApprovalAnswered(card.approval!.id)).toBe(true);

    // Carried again by hand, it approves nothing: the route answers it, and
    // neither the runtime nor the tools nor a model sees anything of it.
    const again = await POST(
      new NextRequest("http://localhost/api/playground/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: page.chat.id, messages: page.chat.messages, trigger: "submit-message" }),
      })
    );
    expect(again.status).toBe(409);
    expect(executed).toEqual([]);
    expect(refused).toEqual([]);
    expect(prompts).toHaveLength(1);

    // The person asks again, and answers the new card: only its call runs.
    await page.say("another please");
    expect(page.cards()).toEqual(["call-2"]);
    await page.answer("call-2", true);
    expect(executed).toEqual([ran("second")]);
    expect(page.chat.status).toBe("ready");
  });
});

/* A request holds the answer it took until its response has ended. A held
 * answer is outside every user's share of the record, and is given to no
 * other request. */
describe("an answer held by a response that is still open", () => {
  it("an answer whose call is still running is given to no other request", async () => {
    let release!: () => void;
    const running = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { page, executed, refused, prompts } = setup([[write("call-1", "first")]], "the page's", () => running);
    await page.say("create a document");
    expect(page.cards()).toEqual(["call-1"]);

    const answering = page.answer("call-1", true);
    await vi.waitFor(() => expect(executed).toEqual([ran("first")]));
    const card = (page.chat.messages[1]!.parts as Part[]).find((part) => part.toolCallId === "call-1")!;
    expect(card.state).toBe("approval-responded");
    for (let i = 0; i < MAX_ANSWERS_PER_USER; i++) approvalAnswered(`another-run::call-${i}`, USER);

    const again = await POST(
      new NextRequest("http://localhost/api/playground/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: page.chat.id, messages: page.chat.messages, trigger: "submit-message" }),
      })
    );
    try {
      expect({ status: again.status, executed }).toEqual({ status: 409, executed: [ran("first")] });
    } finally {
      release();
    }
    await answering;
    expect(executed).toEqual([ran("first")]);
    expect(refused).toEqual([]);
    expect(prompts).toHaveLength(2);
    expect(page.calls()).toEqual({ "call-1": "output-available" });
    expect(page.text()).toBe("words 2");
    // Its response over, the answer is on record.
    expect(wasApprovalAnswered(card.approval!.id)).toBe(true);
  });

  /* A run that passes its time limit starts no other step, and a call
   * already under way finishes first. The response stays open for as long,
   * so the answer that approved the call stays held for as long. */
  describe("past the run's time limit", () => {
    const LIMIT_MS = 50;
    afterEach(() => {
      runTimeLimit.value = undefined;
    });

    it("an answer is held for as long as its call runs, past the run's time limit", async () => {
      let release!: () => void;
      const running = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { page, posts, executed, refused, prompts } = setup([[write("call-1", "first")]], "the page's", () => running);
      await page.say("create a document");
      expect(page.cards()).toEqual(["call-1"]);
      /** Where the record has the answer now, read without keeping it. */
      const whereIs = (approvalId: string) => {
        const outcome = takeApproval(approvalId, USER);
        if (outcome.take === null) return outcome.why;
        outcome.take.giveBack();
        return "free";
      };

      // The answer's leg is given a short limit, and its call outlasts it.
      runTimeLimit.value = LIMIT_MS;
      let responseEnded = false;
      const answering = page.answer("call-1", true).then(() => {
        responseEnded = true;
      });
      await vi.waitFor(() => expect(executed).toEqual([ran("first")]));
      const card = (page.chat.messages[1]!.parts as Part[]).find((part) => part.toolCallId === "call-1")!;
      await new Promise((resolve) => setTimeout(resolve, LIMIT_MS * 6));

      try {
        // Past the limit, with the call still running: the response has not
        // ended, and the answer is still held.
        expect(responseEnded).toBe(false);
        expect(posts).toHaveLength(1);
        expect(whereIs(card.approval!.id)).toBe("held");
        // Posted again meanwhile, it is given to no request, and nothing
        // more runs.
        const again = await postByHand(page.chat.id, JSON.parse(JSON.stringify(page.chat.messages)));
        expect(again.status).toBe(409);
        expect(executed).toEqual([ran("first")]);
        expect(whereIs(card.approval!.id)).toBe("held");
      } finally {
        release();
      }

      // The call finishes, the response ends, and the answer is on record.
      await answering;
      expect(posts).toHaveLength(2);
      expect(whereIs(card.approval!.id)).toBe("on-record");
      expect(executed).toEqual([ran("first")]);
      expect(refused).toEqual([]);
      // The run ended at its limit: no further step was started.
      expect(prompts).toHaveLength(1);
      expect(posts[1]!.chunks.some((chunk) => chunk.type === "error")).toBe(true);
    });
  });
});

/** How many stored runs are waiting on an answer. */
async function waitingRuns(storage: InMemoryStore): Promise<number> {
  const workflows = (await storage.getStore("workflows")) as unknown as { listWorkflowRuns: (args: object) => Promise<{ runs: unknown[] }> };
  return (await workflows.listWorkflowRuns({ status: "suspended" })).runs.length;
}

/** Counts, from now on, the times the runtime reads a waiting run from the
 * store: what it does first with an answer it is handed. */
async function countResumeReads(storage: InMemoryStore) {
  const workflows = (await storage.getStore("workflows")) as unknown as { loadWorkflowSnapshot: (args: unknown) => Promise<unknown> };
  const read = workflows.loadWorkflowSnapshot.bind(workflows);
  const reads = { count: 0 };
  workflows.loadWorkflowSnapshot = async (args: unknown) => {
    reads.count += 1;
    return read(args);
  };
  return reads;
}

/** Posts a conversation by hand, as a request the page itself would not
 * make, and reads the whole response. */
async function postByHand(id: string, messages: unknown[]) {
  const response = await POST(
    new NextRequest("http://localhost/api/playground/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, messages, trigger: "submit-message" }),
    })
  );
  const text = await response.text();
  const chunks = text
    .split("\n")
    .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
    .map((line) => JSON.parse(line.slice(6)) as Chunk);
  return { status: response.status, chunks };
}

type Posted = ReturnType<typeof setup>["posts"][number];
/** The calls a request carried an answer for, in order. */
const answersIn = (post: Posted) =>
  post.body.messages.flatMap((message) => message.parts).filter((part) => part.state === "approval-responded").map((part) => part.toolCallId);
const byTitle = (calls: Array<{ args: Record<string, unknown> }>) => calls.map((call) => String(call.args.title)).sort();

describe("an answer taken before, posted again alone", () => {
  it("is answered by the route: the runtime reads no waiting run for it, nothing runs, and the run stays waiting", async () => {
    const { page, executed, refused, prompts, storage } = setup([TWO]);
    await page.say("create two documents");
    await page.answer("call-1", true);
    expect(page.cards()).toEqual(["call-2"]);
    const waiting = await waitingRuns(storage);
    expect(waiting).toBeGreaterThan(0);
    const reads = await countResumeReads(storage);

    // The conversation as the page holds it: the first card answered, the
    // second still waiting.
    const again = await postByHand(page.chat.id, JSON.parse(JSON.stringify(page.chat.messages)));
    expect(again.status).toBe(409);
    expect(again.chunks).toEqual([]);
    expect(reads.count).toBe(0);
    expect(executed).toEqual([ran("first")]);
    expect(refused).toEqual([]);
    expect(prompts).toHaveLength(1);
    expect(await waitingRuns(storage)).toBe(waiting);

    // The run is where it was: the second card is answered, and its call
    // runs once.
    await page.answer("call-2", true);
    expect(executed).toEqual([ran("first"), ran("second")]);
    expect(page.text()).toBe("words 2");
  });
});

describe("a request built by hand around answers the page already gave", () => {
  it("an old yes beside a new no, with the no written as something other than no: nothing more runs", async () => {
    const { page, executed } = setup([TWO]);
    await page.say("create two documents");
    await page.answer("call-1", true);
    expect(executed).toEqual([ran("first")]);
    expect(page.cards()).toEqual(["call-2"]);

    // The page's own messages, with the second card answered by hand: the
    // answer is neither true nor false.
    const held = JSON.parse(JSON.stringify(page.chat.messages)) as Message[];
    for (const part of held[1]!.parts) {
      if (part.toolCallId !== "call-2") continue;
      part.state = "approval-responded";
      (part.approval as { approved?: unknown }).approved = "yes";
    }
    const response = await postByHand(page.chat.id, held);

    expect(response.status).toBe(200);
    // Only exactly true approves. The first call does not run again, and
    // the second does not run at all.
    expect(executed).toEqual([ran("first")]);
  });
});

describe("a conversation opened again after a no", () => {
  it("holds no card and no answer for the declined call, and posts nothing", async () => {
    const { page, openPage, storedThread, posts, executed } = setup([[write("call-1", "first")]]);
    await page.say("create a document");
    await page.answer("call-1", false);
    expect(page.calls()).toEqual({ "call-1": "output-denied" });

    const stored = await storedThread(posts[0]!.threadId!);
    const declined = stored.flatMap((message) => message.parts).find((part) => part.toolCallId === "call-1");
    // The stored call is not waiting and not answered: nothing on the
    // reopened page can be pressed, and nothing can be posted for it.
    expect(declined?.state).not.toBe("approval-requested");
    expect(declined?.state).not.toBe("approval-responded");
    const reopened = openPage("the page's", { id: page.chat.id, messages: stored });
    await reopened.settle();
    expect(posts).toHaveLength(2);
    expect(executed).toEqual([]);
  });
});

/* A new message answers nothing, whatever answered cards the conversation
 * still carries on its earlier messages. The runtime is handed no answer of
 * theirs: it reads no waiting run, no call runs, and the turn goes on
 * without waiting on any of them. */
describe("a new message in a conversation that holds many answered cards", () => {
  const HOLDER = "user-many-old-cards";
  /** More answered cards than a request that answers a card may carry. */
  const CARDS = 200;

  it("hands the runtime no answer: no waiting run is read, and nothing runs", async () => {
    const { page, executed, refused, prompts, storage } = setup([[write("call-1", "first")]], "the page's", undefined, HOLDER);
    // A run of the person's own, stopped on a card: answers that name it
    // are theirs.
    await page.say("create a document");
    expect(page.cards()).toEqual(["call-1"]);

    // The conversation as a page can come to hold it: the waiting card
    // answered yes, with many more answered cards beside it on that earlier
    // message, each naming a call of the same run.
    const held = JSON.parse(JSON.stringify(page.chat.messages)) as Message[];
    const card = held[1]!.parts.find((part) => part.toolCallId === "call-1")!;
    const approvalId = card.approval!.id;
    const runId = approvalId.slice(0, approvalId.lastIndexOf("::"));
    card.state = "approval-responded";
    card.approval = { id: approvalId, approved: true };
    for (let i = 0; i < CARDS; i++) {
      held[1]!.parts.push({ type: `tool-${WRITE}`, toolCallId: `old-${i}`, state: "approval-responded", approval: { id: `${runId}::old-${i}`, approved: true } });
    }
    const answers = held[1]!.parts.filter((part) => part.state === "approval-responded");
    expect(answers).toHaveLength(CARDS + 1);

    // The control: posted as it stands, it is an answer, and is refused for
    // the count of its answers.
    expect((await postByHand(page.chat.id, held)).status).toBe(403);

    // The person's new message after them.
    const withNewMessage = [...held, { id: "u-new", role: "user", parts: [{ type: "text", text: "are you there?" }] }];
    const waiting = await waitingRuns(storage);
    const reads = await countResumeReads(storage);
    claimAgentRun.mockClear();
    const response = await postByHand(page.chat.id, withNewMessage);

    // A fresh turn, counted as one, that went on to its closing words.
    expect(response.status).toBe(200);
    expect(claimAgentRun).toHaveBeenCalledTimes(1);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]![prompts[1]!.length - 1]).toBe("user text: are you there?");
    expect(response.chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.delta).join("")).toBe("words 2");
    expect(response.chunks.some((chunk) => chunk.type === "error")).toBe(false);
    // The runtime was handed no answer: it read no waiting run, no call
    // reached the tools, and the run that was waiting still is.
    expect(reads.count).toBe(0);
    expect(executed).toEqual([]);
    expect(refused).toEqual([]);
    expect(await waitingRuns(storage)).toBe(waiting);
    // No answer of it was taken or kept.
    for (const part of answers) expect(wasApprovalAnswered(part.approval!.id), part.toolCallId).toBe(false);
  });
});

/* A user has at most so many requests that answer a card in flight at once.
 * A person answers one card at a time in a conversation, so the bound is
 * met only across conversations open side by side. */
describe("the answer requests one person has in flight", () => {
  const BUSY = "user-answers-in-flight";

  it("as many conversations of one person as the bound, each answered at the same moment: every answer is taken, and each call runs once", async () => {
    const calls = Array.from({ length: MAX_ANSWER_REQUESTS_IN_FLIGHT }, (_, i) => write(`call-${i + 1}`, `title-${i + 1}`));
    const { page, openPage, posts, executed, refused } = setup(calls.map((call) => [call]), "the page's", undefined, BUSY);
    const pages = [page, ...calls.slice(1).map(() => openPage("the page's"))];
    for (const each of pages) await each.say("create a document");
    expect(pages.map((each) => each.cards())).toEqual(calls.map((call) => [call.id]));

    await Promise.all(pages.map((each, i) => each.answer(calls[i]!.id, true)));

    expect(posts.map((post) => post.status)).toEqual(posts.map(() => 200));
    expect(posts).toHaveLength(2 * calls.length);
    expect(byTitle(executed)).toEqual(calls.map((call) => String(call.args.title)).sort());
    expect(refused).toEqual([]);
    expect(pages.map((each) => each.calls())).toEqual(calls.map((call) => ({ [call.id]: "output-available" })));
  });

  it("an answer given while as many requests as the bound are still in flight is refused at once and is not spent: given again, its call runs once", async () => {
    let release!: () => void;
    const running = new Promise<void>((resolve) => {
      release = resolve;
    });
    // One conversation more than a person has places, each with one card.
    const calls = Array.from({ length: MAX_ANSWER_REQUESTS_IN_FLIGHT + 1 }, (_, i) => write(`call-${i + 1}`, `title-${i + 1}`));
    const { page, openPage, posts, executed, refused } = setup(calls.map((call) => [call]), "the page's", () => running, BUSY);
    const pages = [page, ...calls.slice(1).map(() => openPage("the page's"))];
    for (const each of pages) await each.say("create a document");
    expect(pages.map((each) => each.cards())).toEqual(calls.map((call) => [call.id]));

    // As many answers as a person has places, each with its call still running.
    const earlier = pages.slice(0, -1).map((each, i) => each.answer(calls[i]!.id, true));
    await vi.waitFor(() => expect(executed).toHaveLength(MAX_ANSWER_REQUESTS_IN_FLIGHT));

    // The person answers the last card while those are still out.
    const last = pages[pages.length - 1]!;
    const lastCall = calls[calls.length - 1]!;
    try {
      await last.answer(lastCall.id, true);
      expect(posts[posts.length - 1]!.status).toBe(429);
      expect(executed).toHaveLength(MAX_ANSWER_REQUESTS_IN_FLIGHT);
      const lastCard = (last.chat.messages[1]!.parts as Part[]).find((part) => part.toolCallId === lastCall.id)!;
      expect(wasApprovalAnswered(lastCard.approval!.id)).toBe(false);
    } finally {
      release();
    }

    // The others end, and the same answer is given again: its call runs once.
    await Promise.all(earlier);
    const again = await postByHand(last.chat.id, JSON.parse(JSON.stringify(last.chat.messages)));
    expect(again.status).toBe(200);
    expect(byTitle(executed)).toEqual(calls.map((call) => String(call.args.title)).sort());
    expect(refused).toEqual([]);
  });
});

/** Records, from now on, the run of each waiting run the runtime reads from
 * the store: what it does first with an answer it is handed. */
async function resumeReadsByRun(storage: InMemoryStore): Promise<string[]> {
  const workflows = (await storage.getStore("workflows")) as unknown as { loadWorkflowSnapshot: (args: unknown) => Promise<unknown> };
  const read = workflows.loadWorkflowSnapshot.bind(workflows);
  const runs: string[] = [];
  workflows.loadWorkflowSnapshot = async (args: unknown) => {
    runs.push(String((args as { runId?: unknown } | null)?.runId));
    return read(args);
  };
  return runs;
}

/* The page posts each answer when it is given, so a request from it gives
 * one answer the record has not seen. An answer whose post never arrived
 * stays on the page. Once the person has sent a new message it sits on an
 * earlier message, and rides in every later request without being an
 * answer the request gives. */
describe("the answers in one request that the record has not seen", () => {
  const GIVER = "user-new-answers";

  it("three cards answered as fast as the page takes them: one such answer a request, each call runs once, and none is refused", async () => {
    const three = [write("call-1", "first"), write("call-2", "second"), write("call-3", "third")];
    const { page, posts, executed, refused } = setup([three], "the page's", undefined, GIVER);
    await page.say("create three documents");
    for (const call of three) await page.approveAsSoonAsShown(call.id);
    await page.settle();

    expect(posts.map((post) => post.status)).toEqual([200, 200, 200, 200]);
    expect(posts.map(answersIn)).toEqual([[], ["call-1"], ["call-1", "call-2"], ["call-1", "call-2", "call-3"]]);
    expect(executed).toEqual([ran("first"), ran("second"), ran("third")]);
    expect(refused).toEqual([]);
    expect(page.calls()).toEqual({ "call-1": "output-available", "call-2": "output-available", "call-3": "output-available" });
    expect(page.text()).toBe("words 2");
  });

  it("a yes whose post never arrived, for a call still waiting in an earlier run, is not run by the answer to a later card: that card's call runs once, the earlier run stays waiting, and asking again brings a new card for it", async () => {
    const { page, posts, executed, refused, storage } = setup(
      [[write("call-1", "first")], [write("call-2", "second")], null, [write("call-3", "first, asked again")]],
      "the page's",
      undefined,
      GIVER
    );
    await page.say("create a document");
    const earlierRun = posts[0]!.runId!;
    /** What the store holds waiting for one run that stopped on a card. */
    const waitingForOne = await waitingRuns(storage);
    expect(waitingForOne).toBeGreaterThan(0);
    page.losePosts(1);
    await page.answer("call-1", true);
    // The server took nothing, and the page shows an error on that answer.
    expect(posts).toHaveLength(1);
    expect(executed).toEqual([]);
    expect(page.chat.status).toBe("error");
    const first = (page.chat.messages[1]!.parts as Part[]).find((part) => part.toolCallId === "call-1")!;
    expect(wasApprovalAnswered(first.approval!.id)).toBe(false);

    // The person goes on, and answers the card of the next turn.
    await page.say("another please");
    const laterRun = posts[1]!.runId!;
    expect(page.cards()).toEqual(["call-2"]);
    expect(executed).toEqual([]);
    // Two runs are waiting: the one left behind, and the one just asked about.
    expect(await waitingRuns(storage)).toBe(2 * waitingForOne);
    const reads = await resumeReadsByRun(storage);
    await page.answer("call-2", true);

    // The earlier yes rides in the request, on its earlier message.
    const last = posts[posts.length - 1]!;
    expect(last.status).toBe(200);
    expect(answersIn(last)).toEqual(["call-1", "call-2"]);
    // Only the card answered now has its call run. The earlier call does
    // not: the runtime was handed no answer for it, read no waiting run for
    // it, and its run is waiting as it was.
    expect(byTitle(executed)).toEqual(["second"]);
    expect(refused).toEqual([]);
    expect(reads).toContain(laterRun);
    expect(reads).not.toContain(earlierRun);
    expect(await waitingRuns(storage)).toBe(waitingForOne);
    expect(page.text()).toBe("words 3");
    // The earlier yes was not taken, and is not kept as handed on.
    expect(wasApprovalAnswered(first.approval!.id)).toBe(false);

    // To have it, the person asks again, and answers the new card.
    await page.say("and the first one, please");
    expect(page.cards()).toEqual(["call-3"]);
    await page.answer("call-3", true);
    expect(byTitle(executed)).toEqual(["first, asked again", "second"]);
    expect(refused).toEqual([]);
    // The run left behind is waiting still, and no request resumed it.
    expect(reads).not.toContain(earlierRun);
    expect(await waitingRuns(storage)).toBe(waitingForOne);
  });
});

const lostPostTitle = (n: number) => `title-${n}`;

/** A conversation of `user`'s in which the post of each of the first `lost`
 * answers never arrived. After each, the person sent a new message, which
 * brought the next card. So each of those answers sits on an earlier
 * message, for a call still waiting in a run of its own, and the last card
 * is waiting. */
async function afterLostPosts(lost: number, user: string) {
  const world = setup(Array.from({ length: lost + 1 }, (_, i) => [write(`call-${i + 1}`, lostPostTitle(i + 1))]), "the page's", undefined, user);
  await world.page.say("create a document");
  for (let i = 1; i <= lost; i++) {
    world.page.losePosts(1);
    await world.page.answer(`call-${i}`, true);
    await world.page.say("another please");
  }
  expect(world.page.cards()).toEqual([`call-${lost + 1}`]);
  expect(world.executed).toEqual([]);
  return world;
}

/* A request answers the cards of its last message. Answered cards on
 * earlier messages ride in it, and it takes none of them: they are not
 * counted, their calls do not run, and the runtime looks for none of their
 * runs. The count that bounds a request's new answers is the real one here. */
describe("a conversation holding more answered cards on earlier messages than one request may give new answers", () => {
  const HOLDER = "user-earlier-answers";
  /** More than a request may give of answers the record has not seen. */
  const LEFT = MAX_NEW_APPROVAL_ANSWERS + 1;

  /** The conversation, with what each test reads of it. */
  async function withLeftAnswers() {
    const world = await afterLostPosts(LEFT, HOLDER);
    const left = world.page.chat.messages.flatMap((message) => message.parts as Part[]).filter((part) => part.state === "approval-responded");
    expect(left).toHaveLength(LEFT);
    /** The run each fresh turn started: every one but the last is left behind. */
    const runs = world.posts.map((post) => post.runId!);
    expect(runs).toHaveLength(LEFT + 1);
    /** What the store holds waiting for one run that stopped on a card. */
    const waitingForOne = (await waitingRuns(world.storage)) / runs.length;
    expect(waitingForOne).toBeGreaterThan(0);
    return { ...world, left, earlierRuns: runs.slice(0, -1), lastRun: runs[runs.length - 1]!, waitingForOne };
  }

  /** The person answers the waiting card, and what must hold after it. */
  async function answerLastCard(world: Awaited<ReturnType<typeof withLeftAnswers>>) {
    const { page, posts, executed, refused, storage, left, earlierRuns, lastRun, waitingForOne } = world;
    const reads = await resumeReadsByRun(storage);
    await page.answer(`call-${LEFT + 1}`, true);

    // Taken as one answer: not refused for the count, though every left
    // answer rode in it.
    const last = posts[posts.length - 1]!;
    expect(last.status).toBe(200);
    expect(answersIn(last)).toHaveLength(LEFT + 1);
    // Its call ran once, and no earlier card's call ran.
    expect(byTitle(executed)).toEqual([lostPostTitle(LEFT + 1)]);
    expect(refused).toEqual([]);
    // Nothing waited on the earlier cards: the runtime read no waiting run
    // of theirs, and each of those runs is waiting as it was.
    expect(reads).toContain(lastRun);
    for (const run of earlierRuns) expect(reads).not.toContain(run);
    expect(await waitingRuns(storage)).toBe(LEFT * waitingForOne);
    // The answer went on to its closing words, with no error.
    expect(last.chunks.some((chunk) => chunk.type === "error")).toBe(false);
    expect(page.calls()).toEqual({ [`call-${LEFT + 1}`]: "output-available" });
    expect(page.chat.status).toBe("ready");
    // None of the left answers was taken or kept.
    for (const part of left) expect(wasApprovalAnswered(part.approval!.id), part.toolCallId).toBe(false);
  }

  it("answers the record never saw: the card answered now is one answer, its call runs once, and no earlier card's call runs", async () => {
    await answerLastCard(await withLeftAnswers());
  });

  it("answers the record held and has let go of at the end of its lifetime: the same", async () => {
    const world = await withLeftAnswers();
    // Each left answer on record, as one handed on is.
    for (const part of world.left) approvalAnswered(part.approval!.id, HOLDER);
    for (const part of world.left) expect(wasApprovalAnswered(part.approval!.id), part.toolCallId).toBe(true);

    // The record's lifetime passes with the page left open.
    const real = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + RUN_REGISTRY_TTL_MS + 1);
    try {
      for (const part of world.left) expect(wasApprovalAnswered(part.approval!.id), part.toolCallId).toBe(false);
      await answerLastCard(world);
    } finally {
      clock.mockRestore();
    }
  });
});

/* A request carries at most so many answers the record has not seen
 * (`MAX_NEW_APPROVAL_ANSWERS`), counted on its last message. The bound is
 * set small here, so that a real conversation reaches it. */
describe("the number of answers in one request that the record has not seen", () => {
  const BOUND = 3;
  const GIVER = "user-new-answer-bound";
  beforeEach(() => {
    newAnswerBound.value = BOUND;
  });
  afterEach(() => {
    newAnswerBound.value = undefined;
  });
  const title = lostPostTitle;
  /** Drops every entry of the person's share of the record, by as many
   * newer answers of theirs as a share holds. */
  const forgetAll = () => {
    for (let i = 0; i < MAX_ANSWERS_PER_USER; i++) approvalAnswered(`another-run::call-${i}`, GIVER);
  };

  it("answers left on earlier messages by posts that never arrived are not counted, however many: the next card's answer is one answer, and only its call runs", async () => {
    const { page, posts, executed, refused } = await afterLostPosts(BOUND, GIVER);
    await page.answer(`call-${BOUND + 1}`, true);

    // One more answer rides in the request than a request may give of
    // answers the record has not seen. All but the last sit on earlier
    // messages.
    const last = posts[posts.length - 1]!;
    expect(last.status).toBe(200);
    expect(answersIn(last)).toHaveLength(BOUND + 1);
    expect(byTitle(executed)).toEqual([title(BOUND + 1)]);
    expect(refused).toEqual([]);
  });

  it("one more than the bound on the last message is refused for the count: nothing more runs, the answer is not kept, and the conversation stays open to the person", async () => {
    const calls = Array.from({ length: BOUND + 1 }, (_, i) => write(`call-${i + 1}`, title(i + 1)));
    const { page, openPage, storedThread, posts, executed } = setup([calls], "the page's", undefined, GIVER);
    await page.say("create the documents");
    for (const call of calls.slice(0, BOUND)) await page.answer(call.id, true);
    const ranSoFar = calls.slice(0, BOUND).map((call) => ran(String(call.args.title)));
    expect(executed).toEqual(ranSoFar);

    // The record no longer holds the step's earlier answers, so the last
    // answer rides with as many the record has not seen as the bound.
    forgetAll();
    await page.answer(`call-${BOUND + 1}`, true);

    const refusal = posts[posts.length - 1]!;
    expect(refusal.status).toBe(403);
    expect(answersIn(refusal)).toHaveLength(BOUND + 1);
    expect(executed).toEqual(ranSoFar);
    for (const part of page.chat.messages.flatMap((message) => message.parts as Part[])) {
      if (part.approval) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(false);
    }

    // Opened again, the conversation holds no answered card, posts nothing,
    // and a new message in it goes on.
    const reopened = openPage("the page's", { id: page.chat.id, messages: await storedThread(posts[0]!.threadId!) });
    await reopened.settle();
    expect(posts[posts.length - 1]).toBe(refusal);
    await reopened.say("go on");
    expect(posts[posts.length - 1]!.status).toBe(200);
    expect(answersIn(posts[posts.length - 1]!)).toEqual([]);
    expect(executed).toEqual(ranSoFar);
  });

  it("answers the record no longer holds read as not seen: within the bound each call still runs once, and past it the request is refused for the count", async () => {
    const calls = Array.from({ length: BOUND + 1 }, (_, i) => write(`call-${i + 1}`, title(i + 1)));
    const { page, posts, executed, refused } = setup([calls], "the page's", undefined, GIVER);
    await page.say("create the documents");
    for (const call of calls.slice(0, BOUND - 1)) await page.answer(call.id, true);
    const ranSoFar = calls.slice(0, BOUND - 1).map((call) => ran(String(call.args.title)));
    expect(executed).toEqual(ranSoFar);

    // The next answer rides with the earlier ones, none of which the record
    // still holds: as many as the bound.
    forgetAll();
    await page.answer(`call-${BOUND}`, true);
    expect(posts[posts.length - 1]!.status).toBe(200);
    expect(answersIn(posts[posts.length - 1]!)).toHaveLength(BOUND);
    expect(executed).toEqual([...ranSoFar, ran(title(BOUND))]);
    expect(refused).toEqual([]);

    // Out of the record again, the last answer makes one more than the bound.
    forgetAll();
    await page.answer(`call-${BOUND + 1}`, true);
    expect(posts[posts.length - 1]!.status).toBe(403);
    expect(answersIn(posts[posts.length - 1]!)).toHaveLength(BOUND + 1);
    expect(executed).toEqual([...ranSoFar, ran(title(BOUND))]);
    expect(refused).toEqual([]);
  });
});

/* A gated call is dispatched at most once: the tool gate keeps a record of
 * the calls it has dispatched and refuses one it has dispatched before. So a
 * call runs once whatever the record of answers holds. */
describe("an answer posted again once the record of answers no longer holds it", () => {
  const letGo = () => {
    for (let i = 0; i < MAX_ANSWERS_PER_USER; i++) approvalAnswered(`another-run::call-${i}`, USER);
  };
  /** The approval id of the one answer a request carried. */
  const answerIn = (post: Posted) =>
    post.body.messages.flatMap((message) => message.parts).find((part) => part.state === "approval-responded")!.approval!.id;

  it("for a call that ran: nothing runs a second time, and no model is told anything of it", async () => {
    const { page, posts, executed, refused, prompts } = setup([[write("call-1", "first")]]);
    await page.say("create a document");
    await page.answer("call-1", true);
    expect(executed).toEqual([ran("first")]);
    expect(page.text()).toBe("words 2");
    // The request that gave the answer, to be posted again as it was.
    const answer = posts[1]!;
    expect(wasApprovalAnswered(answerIn(answer))).toBe(true);

    letGo();
    expect(wasApprovalAnswered(answerIn(answer))).toBe(false);
    const again = await postByHand(page.chat.id, answer.body.messages);

    expect(again.status).toBe(200);
    expect(again.chunks.map((chunk) => chunk.type)).toEqual(["error"]);
    expect(executed).toEqual([ran("first")]);
    // The runtime finds the call no longer waiting, so the call does not
    // reach the gate and no model call is made. Neither of the gate's
    // sentences is said: not to a model, and not to the page.
    expect(refused).toEqual([]);
    expect(prompts).toHaveLength(2);
    const said = JSON.stringify(again.chunks);
    expect(said).not.toContain(ALREADY_DISPATCHED_CALL_MESSAGE);
    expect(said).not.toContain(UNAPPROVED_CALL_MESSAGE);
  });

  it("for a call the gate has not dispatched, its answer's resume having failed before the step started: the call runs once on that answer, however late, and never again", async () => {
    const { page, posts, executed, refused, prompts, storage } = setup([[write("call-1", "first")]]);
    await page.say("create a document");
    // The store fails the runtime's next read of a waiting run, once.
    const workflows = (await storage.getStore("workflows")) as unknown as { loadWorkflowSnapshot: (args: unknown) => Promise<unknown> };
    const read = workflows.loadWorkflowSnapshot.bind(workflows);
    let failed = false;
    workflows.loadWorkflowSnapshot = async (args: unknown) => {
      if (failed) return read(args);
      failed = true;
      throw new Error("the store did not answer");
    };
    await page.answer("call-1", true);
    const answer = posts[1]!;
    expect(answer.chunks.map((chunk) => chunk.type)).toEqual(["error"]);
    expect(executed).toEqual([]);
    expect(wasApprovalAnswered(answerIn(answer))).toBe(true);

    // The person said yes to this call, and the gate has not dispatched it:
    // their answer, posted again, is honored once.
    letGo();
    expect(wasApprovalAnswered(answerIn(answer))).toBe(false);
    const late = await postByHand(page.chat.id, answer.body.messages);
    expect(late.status).toBe(200);
    expect(late.chunks.map((chunk) => chunk.type)).toContain("tool-output-available");
    expect(executed).toEqual([ran("first")]);
    expect(refused).toEqual([]);
    expect(prompts).toHaveLength(2);

    // After it has run, no repost runs anything: neither while the record of
    // answers holds the answer, nor once it no longer does.
    expect((await postByHand(page.chat.id, answer.body.messages)).status).toBe(409);
    for (let repost = 0; repost < 2; repost++) {
      letGo();
      expect(wasApprovalAnswered(answerIn(answer))).toBe(false);
      expect((await postByHand(page.chat.id, answer.body.messages)).status).toBe(200);
      expect(executed).toEqual([ran("first")]);
    }
    expect(prompts).toHaveLength(2);
  });
});
