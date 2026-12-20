/**
 * A tool call from the agent outlasts a file crossing's own deadline, and a
 * write that timed out is never run again by the agent layer.
 *
 * With the SDK's default (60 s), the call's clock started before the
 * crossing's (also 60 s), so a slow upload came back as a timeout while the
 * file could still land. The agent now calls with the timeout the tool
 * tester uses.
 *
 * What retries a tool call: nothing in the agent layer. Mastra's tool step
 * catches what a tool's execute throws and hands it to the model as that
 * call's error (no step retries, no workflow retry), and `wrapMcpTools`
 * calls once. The last test pins that through a real agent turn: a write
 * whose call times out crosses the boundary exactly once.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { InMemoryStore } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";
import { MockLanguageModelV3 } from "ai/test";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

const callTool = vi.fn(async () => ({ content: [{ type: "text", text: "ok" }] }));
vi.mock("@/gateway/in-process-client", () => ({
  connectInProcess: vi.fn(async () => ({
    callTool,
    listTools: async () => ({
      tools: [{ name: "gws-mcp__drive_upload_file", description: "upload", inputSchema: { type: "object", properties: {} } }],
    }),
  })),
}));
vi.mock("@/gateway/mcp-server", async (orig) => ({
  ...(await orig<typeof import("@/gateway/mcp-server")>()),
  createMcpServer: vi.fn(() => ({ marker: "server" })),
}));
vi.mock("@/gateway/service-launch", () => ({ offeredServiceIdsFor: vi.fn(async () => new Set()) }));
vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));
vi.mock("@datatorag-mcp/config", async (orig) => ({
  ...(await orig<typeof import("@datatorag-mcp/config")>()),
  getEnv: () => ({ GATEWAY_BASE_URL: "https://gw.example.test" }),
}));

const { buildPluginRequestContext, resolveUserPluginTools, wrapMcpTools } = await import("./client");
const { CROSSING_CALL_TIMEOUT_MS, TRANSFER_TIMEOUT_MS } = await import("@/gateway/file-crossing");

afterEach(() => vi.clearAllMocks());

describe("the agent's tool calls", () => {
  it("are made with the timeout that outlasts a crossing's deadline", async () => {
    const tools = await resolveUserPluginTools({ requestContext: buildPluginRequestContext({ userId: "user-1" }) });
    const upload = tools["gws-mcp__drive_upload_file"] as { execute: (input: unknown) => Promise<unknown> };
    await upload.execute({ file: { type: "upload", upload_id: "u" } });
    expect(callTool).toHaveBeenCalledWith(
      { name: "gws-mcp__drive_upload_file", arguments: { file: { type: "upload", upload_id: "u" } } },
      undefined,
      { timeout: CROSSING_CALL_TIMEOUT_MS }
    );
    expect(CROSSING_CALL_TIMEOUT_MS).toBeGreaterThan(TRANSFER_TIMEOUT_MS);
  });
});

/** A model that calls one tool, then answers in text whatever came back. */
function modelCallingOnce(toolName: string) {
  let step = 0;
  return new MockLanguageModelV3({
    doStream: async () => {
      step += 1;
      const first = step === 1;
      const parts: unknown[] = [{ type: "stream-start", warnings: [] }];
      if (first) parts.push({ type: "tool-call", toolCallId: "call-1", toolName, input: "{}" });
      else parts.push({ type: "text-start", id: "t0" }, { type: "text-delta", id: "t0", delta: "done" }, { type: "text-end", id: "t0" });
      parts.push({
        type: "finish",
        finishReason: first ? "tool-calls" : "stop",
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

describe("a write whose call timed out", () => {
  it("crosses the boundary once, and its error goes back to the model", async () => {
    const name = "gws-mcp__drive_upload_file";
    const crossed: string[] = [];
    // A skill run, so nothing waits for an approval and the write runs.
    const tools = wrapMcpTools(
      [{ name, description: "upload", inputSchema: { type: "object", properties: {} } }],
      async (tool) => {
        crossed.push(tool);
        throw new McpError(ErrorCode.RequestTimeout, "Request timed out");
      },
      { skillRun: true }
    );
    const storage = new InMemoryStore();
    const agent = new Agent({
      id: "retry-agent",
      name: "retry",
      instructions: "retry",
      model: () => modelCallingOnce(name) as never,
      tools: () => tools,
      memory: new Memory({ storage, options: { lastMessages: 5 } }),
    });
    const mastra = new Mastra({ storage, agents: { "retry-agent": agent }, logger: false });
    const stream = await mastra.getAgent("retry-agent").stream("go", {
      requestContext: buildPluginRequestContext({ userId: "retry-user" }),
      memory: { thread: "t-retry", resource: "retry-user" },
    });
    const errors: unknown[] = [];
    for await (const part of stream.fullStream) if (part.type === "tool-error") errors.push(part);

    expect(crossed).toEqual([name]);
    expect(errors).toHaveLength(1);
  });
});
