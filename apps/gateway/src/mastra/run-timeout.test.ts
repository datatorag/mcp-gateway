/**
 * A run whose model call never answers is ended, and is never recorded as a
 * run that finished.
 *
 * The runtime does not throw when its abort signal fires. `generate` resolves
 * with an empty answer, and a stream ends with an `abort` chunk and then an
 * ordinary `finish`. Both are pinned here on the production agent, with only
 * the provider's HTTP call stubbed, because the engine and the chat route
 * each depend on it and a mock of the runtime would only repeat our guess.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Mastra } from "@mastra/core/mastra";
import { InMemoryStore } from "@mastra/core/storage";
import { handleChatStream } from "@mastra/ai-sdk";

const TIMEOUT = 150;
vi.mock("./run-timeout", () => ({ SKILL_RUN_TIMEOUT_MS: 150, CHAT_RUN_TIMEOUT_MS: 150 }));
vi.mock("@/lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("@/gateway/connected-accounts", () => ({ listConnectedAccounts: async () => [] }));
vi.mock("@/gateway/playground/threads", () => ({ setThreadTitleIfEmpty: async () => {} }));
vi.mock("@/gateway/track", () => ({ trackAgentRun: () => {} }));
vi.mock("@datatorag-mcp/config", async (orig) => ({
  ...(await orig<typeof import("@datatorag-mcp/config")>()),
  getEnv: () => ({ ANTHROPIC_API_KEY: "test-key", PLAYGROUND_MODEL: "claude-haiku-4-5" }),
}));
let mastra: Mastra;
vi.mock("@/mastra", () => ({ getMastra: () => mastra, DATATORAG_AGENT_ID: "datatorag-playground" }));

const { createDatatoragAgent, DATATORAG_AGENT_ID } = await import("./agents/datatorag");
const { mastraEngine } = await import("@/gateway/skills/engine");
const { readSkillFiles } = await import("@/lib/skills");

beforeEach(() => {
  const storage = new InMemoryStore();
  mastra = new Mastra({
    storage,
    agents: { [DATATORAG_AGENT_ID]: createDatatoragAgent(storage, async () => ({})) },
    logger: false,
  });
  // The provider takes the request and never answers.
  vi.stubGlobal("fetch", (_url: unknown, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("a run whose model call never answers", () => {
  it("fails a scheduled run, rather than resolving with an empty answer", async () => {
    const run = mastraEngine({} as never)({
      userId: "user-1",
      skill: readSkillFiles()[0]!,
      threadId: "t1",
      runId: "r1",
      timezone: "UTC",
    });
    await expect(run).rejects.toMatchObject({ message: expect.stringMatching(/took too long/), toolCalls: [] });
  }, 5_000);

  it("ends a chat stream with an abort chunk ahead of the finish", async () => {
    const stream = (await handleChatStream({
      mastra,
      agentId: DATATORAG_AGENT_ID,
      version: "v6",
      params: {
        messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }],
        memory: { thread: "t2", resource: "user-1" },
        abortSignal: AbortSignal.timeout(TIMEOUT),
      } as never,
    })) as ReadableStream<{ type: string }>;
    const types: string[] = [];
    const reader = stream.getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) types.push(r.value.type);
    expect(types.slice(-2)).toEqual(["abort", "finish"]);
  }, 5_000);
});
