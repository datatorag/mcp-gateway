import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { Memory } from "@mastra/memory";
import { PostgresStore } from "@mastra/pg";
import { MockLanguageModelV3 } from "ai/test";

/**
 * An approval answer is taken by the first request that carries it, with
 * the agent runtime's state in Postgres.
 *
 * The other real-runtime tests of the chat route keep the runtime's state
 * in memory. Production keeps it in Postgres (`mastra/index.ts`), and a run
 * waiting on an answer is a row there. This file runs the same route and
 * runtime on the test database, with the store production uses, and reads
 * what happened where it happened: the tool's own record of the calls that
 * reached it. The model is scripted, so no provider is called.
 */

const USER = "user-taken-once";

const getSessionUserId = vi.fn();
vi.mock("@/lib/session", () => ({ getSessionUserId: () => getSessionUserId() }));
vi.mock("@datatorag-mcp/config", () => ({
  getEnv: () => ({ ANTHROPIC_API_KEY: "test-key", PLAYGROUND_MODEL: "claude-haiku-4-5", PLAYGROUND_MESSAGE_CAP: 100 }),
}));
vi.mock("@/lib/db", () => {
  const chain = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ plan: "free" }] }) }) }) };
  return { db: chain, getDb: () => chain };
});
vi.mock("@/gateway/usage/period", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/usage/period")>()),
  claimAgentRun: async () => ({ ok: true, used: 1, remaining: 24 }),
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
// The route names the conversation when a response ends, through the
// production store. Here the conversation lives in the test database.
vi.mock("@/gateway/playground/threads", () => ({
  userOwnsThread: async () => true,
  setThreadTitleIfEmpty: async () => {},
}));
const getMastra = vi.fn();
vi.mock("@/mastra", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/mastra")>()),
  getMastra: () => getMastra(),
}));

import { approvedCallsOnly, wrapMcpTools } from "@/mastra/mcp/client";
import { resetRunRegistry } from "@/gateway/playground/run-registry";
import { getTestDb, isDockerAvailable, stopTestDb, testDbUrl } from "@/test-utils/db";
import { POST } from "./route";

const WRITE = "gws-mcp__docs_create";
const CALL = "call-1";
const OPENING = [{ id: "u1", role: "user", parts: [{ type: "text", text: "create a document" }] }];

type Chunk = Record<string, unknown>;

const post = (body: unknown) =>
  POST(new NextRequest("http://localhost/api/playground/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

async function drain(response: Response): Promise<Chunk[]> {
  const text = await response.text();
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
    .map((line) => JSON.parse(line.slice(6)) as Chunk);
}

/** A model that makes the one gated call on its first answer in a
 * conversation, and says closing words on every later one. */
function scriptedModel() {
  return new MockLanguageModelV3({
    doStream: async (options: { prompt?: unknown }) => {
      const called = JSON.stringify(options.prompt ?? "").includes(CALL);
      const parts: unknown[] = [{ type: "stream-start", warnings: [] }];
      if (called) parts.push({ type: "text-start", id: "t0" }, { type: "text-delta", id: "t0", delta: "done" }, { type: "text-end", id: "t0" });
      else parts.push({ type: "tool-call", toolCallId: CALL, toolName: WRITE, input: JSON.stringify({ title: "first" }) });
      parts.push({ type: "finish", finishReason: called ? "stop" : "tool-calls", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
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

describe.skipIf(!isDockerAvailable())("an approval carried by several requests at once, with the runtime's state in Postgres", () => {
  let storage: PostgresStore;
  const executed: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const refused: string[] = [];

  beforeAll(async () => {
    await getTestDb();
    storage = new PostgresStore({ id: "taken-once-test-store", connectionString: testDbUrl() });
    await storage.init();
    const wrapped = wrapMcpTools([{ name: WRITE, description: "write", inputSchema: { type: "object", properties: {} } }], async (name, args) => {
      executed.push({ tool: name, args });
      return { content: [{ type: "text", text: "done" }] };
    });
    // As the production resolver holds them.
    const tools = approvedCallsOnly(wrapped, (name) => refused.push(name));
    const model = scriptedModel();
    const agent = new Agent({
      id: "datatorag-playground",
      name: "playground",
      instructions: "test",
      model: () => model as never,
      tools: () => tools as never,
      memory: new Memory({ storage, options: { lastMessages: 20 } }),
    });
    getMastra.mockReturnValue(new Mastra({ storage, agents: { "datatorag-playground": agent }, logger: false }));
    getSessionUserId.mockResolvedValue(USER);
  });

  afterEach(() => {
    executed.length = 0;
    refused.length = 0;
    resetRunRegistry();
  });

  afterAll(async () => {
    await storage?.close();
    await stopTestDb();
  });

  /** A conversation of its own, stopped at the gated call: the request
   * that answers its card with a yes. */
  async function waitingOnOneCard(id: string) {
    const chunks = await drain(await post({ messages: OPENING, id }));
    const asked = chunks.find((chunk) => chunk.type === "tool-approval-request");
    expect(asked, "the run did not stop for an approval").toBeDefined();
    expect(executed).toEqual([]);
    const answered = { type: `tool-${WRITE}`, toolCallId: CALL, state: "approval-responded", input: { title: "first" }, approval: { id: asked!.approvalId, approved: true } };
    return { id, messages: [...OPENING, { id: "a1", role: "assistant", parts: [answered] }] };
  }

  it("the answer given once runs the call once: the control for what follows", async () => {
    const answer = await waitingOnOneCard("conversation-one");
    const response = await post(answer);
    await drain(response);
    expect(response.status).toBe(200);
    expect(executed).toEqual([{ tool: WRITE, args: { title: "first" } }]);
    expect(refused).toEqual([]);
  });

  // Several rounds each, on conversations of their own: the order in which
  // the store answers two requests is not the test's to fix.
  for (const requests of [2, 3]) {
    it(`an approval carried by ${requests} requests at once approves one call`, async () => {
      for (let round = 0; round < 4; round++) {
        executed.length = 0;
        const answer = await waitingOnOneCard(`conversation-of-${requests}-round-${round}`);

        const responses = await Promise.all(Array.from({ length: requests }, () => post(answer)));
        const chunks = await Promise.all(responses.map((response) => drain(response)));

        // One request took the answer: its call ran, and its response went
        // on to the closing words. Every other was answered by the route.
        expect(responses.map((response) => response.status).sort(), String(round)).toEqual([200, ...Array.from({ length: requests - 1 }, () => 409)]);
        expect(executed, String(round)).toEqual([{ tool: WRITE, args: { title: "first" } }]);
        expect(refused).toEqual([]);
        const taken = chunks[responses.findIndex((response) => response.status === 200)]!;
        expect(taken.map((chunk) => chunk.type)).toContain("tool-output-available");
        expect(taken[taken.length - 1]!.type).toBe("finish");

        // The answer is spent: carried once more, it is answered the same way.
        expect((await post(answer)).status).toBe(409);
        expect(executed).toHaveLength(1);
      }
    });
  }
});
