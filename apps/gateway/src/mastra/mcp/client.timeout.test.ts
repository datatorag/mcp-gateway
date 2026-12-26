/**
 * The agent's tool calls: a call that moves a file outlasts the crossing's
 * own deadline, every other call keeps the SDK's default, and a write that
 * timed out is never run again by the agent layer.
 *
 * With the SDK's default (60 s), a crossing call's clock started before the
 * crossing's own 60 s deadline, so a slow upload came back as a timeout
 * while the file could still land.
 *
 * What retries a tool call: nothing in the agent layer. Mastra's tool step
 * catches what a tool's execute throws and hands it to the model as that
 * call's error (no step retries, no workflow retry), and `wrapMcpTools`
 * calls once. The last test pins that on the production agent: the agent
 * built by `createDatatoragAgent` with the production tool resolver
 * (`resolveUserPluginTools`), run as the chat route runs a skill turn
 * (`handleChatStream` with the route's stream version, reasoning, request
 * context, step budget and provider options). Only the model is stubbed, at
 * the provider boundary (the Anthropic HTTP call), and the gateway's own MCP
 * server behind the in-process client, whose upload call times out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Mastra } from "@mastra/core/mastra";
import { InMemoryStore } from "@mastra/core/storage";
import { handleChatStream } from "@mastra/ai-sdk";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

const UPLOAD = "gws-mcp__drive_upload_file";
const SEARCH = "gws-mcp__gmail_search";

const callTool = vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ content: [{ type: "text", text: "ok" }] }));
vi.mock("@/gateway/in-process-client", () => ({
  connectInProcess: vi.fn(async () => ({
    callTool: (...a: unknown[]) => callTool(...a),
    listTools: async () => ({
      tools: [UPLOAD, SEARCH].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })),
    }),
  })),
}));
vi.mock("@/gateway/mcp-server", async (orig) => ({
  ...(await orig<typeof import("@/gateway/mcp-server")>()),
  createMcpServer: vi.fn(() => ({ marker: "server" })),
}));
vi.mock("@/gateway/service-launch", () => ({ offeredServiceIdsFor: vi.fn(async () => new Set()) }));
vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));
vi.mock("@/lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("@/lib/skills", async (orig) => ({
  ...(await orig<typeof import("@/lib/skills")>()),
  getSkillBySlug: vi.fn(async () => ({ slug: "upload-skill", tools: ["drive_upload_file"] })),
}));
vi.mock("@datatorag-mcp/config", async (orig) => ({
  ...(await orig<typeof import("@datatorag-mcp/config")>()),
  getEnv: () => ({ GATEWAY_BASE_URL: "https://gw.example.test", ANTHROPIC_API_KEY: "test-key", PLAYGROUND_MODEL: "claude-haiku-4-5" }),
}));

const { APPROVED_CALL_RUNS_KEY, APPROVED_CALLS_KEY, buildPluginRequestContext, resolveUserPluginTools, SKILL_RUN_CONTEXT_KEY } = await import("./client");
const { CROSSING_CALL_TIMEOUT_MS, TRANSFER_TIMEOUT_MS } = await import("@/gateway/file-crossing");
const { createDatatoragAgent, DATATORAG_AGENT_ID } = await import("../agents/datatorag");
const { RUN_ID_CONTEXT_KEY } = await import("../llm-usage");
const { SKILL_RUN_MAX_STEPS } = await import("../run-steps");
const { skillRunProviderOptions } = await import("../run-effort");

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

type Executable = { execute: (input: unknown, ctx?: unknown) => Promise<unknown> };

describe("the agent's tool calls", () => {
  it("give a call that moves a file the timeout that outlasts a crossing's deadline", async () => {
    // An upload is a write, so the call runs as one the user approved in
    // this request, under the run the approval names.
    const requestContext = buildPluginRequestContext({ userId: "user-1" });
    requestContext.set(APPROVED_CALLS_KEY, new Set(["call-1"]));
    requestContext.set(APPROVED_CALL_RUNS_KEY, new Map([["call-1", new Set(["run-1"])]]));
    const tools = await resolveUserPluginTools({ requestContext });
    await (tools[UPLOAD] as Executable).execute({ file: { type: "upload", upload_id: "u" } }, { toolCallId: "call-1", requestContext });
    expect(callTool).toHaveBeenCalledWith(
      { name: UPLOAD, arguments: { file: { type: "upload", upload_id: "u" } } },
      undefined,
      { timeout: CROSSING_CALL_TIMEOUT_MS }
    );
    expect(CROSSING_CALL_TIMEOUT_MS).toBeGreaterThan(TRANSFER_TIMEOUT_MS);
  });

  it("leave every other call on the SDK's default", async () => {
    const tools = await resolveUserPluginTools({ requestContext: buildPluginRequestContext({ userId: "user-1" }) });
    await (tools[SEARCH] as Executable).execute({ query: "x" });
    expect(callTool).toHaveBeenCalledWith({ name: SEARCH, arguments: { query: "x" } }, undefined, undefined);
  });
});

/** An Anthropic stream: one tool call with empty input, or a short text. */
function anthropicResponse(toolName: string | null): Response {
  const event = (o: unknown) => `event: ${(o as { type: string }).type}\ndata: ${JSON.stringify(o)}\n\n`;
  const block = toolName
    ? [
        event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: toolName, input: {} } }),
        event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } }),
      ]
    : [
        event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } }),
      ];
  const body = [
    event({
      type: "message_start",
      message: {
        id: "m1", type: "message", role: "assistant", model: "test", content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      },
    }),
    ...block,
    event({ type: "content_block_stop", index: 0 }),
    event({
      type: "message_delta",
      delta: { stop_reason: toolName ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    }),
    event({ type: "message_stop" }),
  ].join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("a write whose call timed out, on the production agent", () => {
  const providerCalls: unknown[] = [];

  beforeEach(() => {
    providerCalls.length = 0;
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
      if (!String(url).includes("api.anthropic.com")) return realFetch(url, init);
      providerCalls.push(JSON.parse(String(init?.body ?? "{}")));
      return anthropicResponse(providerCalls.length === 1 ? UPLOAD : null);
    });
  });

  it("crosses the boundary once, and its error goes back to the model", async () => {
    callTool.mockRejectedValue(new McpError(ErrorCode.RequestTimeout, "Request timed out"));
    const storage = new InMemoryStore();
    const mastra = new Mastra({
      storage,
      agents: { [DATATORAG_AGENT_ID]: createDatatoragAgent(storage, resolveUserPluginTools) },
      logger: false,
    });
    // As the chat route builds a skill turn: who, the run id, the skill.
    const requestContext = buildPluginRequestContext({ userId: "retry-user" });
    requestContext.set(RUN_ID_CONTEXT_KEY, "run-retry-1");
    requestContext.set(SKILL_RUN_CONTEXT_KEY, "upload-skill");
    const stream = await handleChatStream({
      mastra,
      agentId: DATATORAG_AGENT_ID,
      version: "v6",
      sendReasoning: true,
      params: {
        messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "upload it" }] }],
        requestContext,
        memory: { thread: "t-retry", resource: "retry-user" },
        runId: "run-retry-1",
        maxSteps: SKILL_RUN_MAX_STEPS,
        providerOptions: skillRunProviderOptions({}),
      } as never,
    });
    const reader = (stream as ReadableStream<unknown>).getReader();
    for (;;) if ((await reader.read()).done) break;

    // The skill run handed the model the upload tool.
    expect(JSON.stringify(providerCalls[0])).toContain(UPLOAD);
    const uploads = callTool.mock.calls.filter((c) => (c[0] as { name: string }).name === UPLOAD);
    expect(uploads).toHaveLength(1);
    // The model was asked again, once, with the call's error in front of it.
    expect(providerCalls).toHaveLength(2);
    expect(JSON.stringify(providerCalls[1])).toContain("Request timed out");
  });
});
