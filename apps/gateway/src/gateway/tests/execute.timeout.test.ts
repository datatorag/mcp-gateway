/**
 * The runner's in-process calls that move a file outlast a file crossing's
 * own deadline; every other call keeps the SDK's default.
 *
 * With the SDK's default (60 s), the call's clock started before the
 * crossing's (also 60 s), so a slow upload came back as a timeout of the
 * call while the file could still land, and a case's next step could write
 * it again. The server and the client are stubbed, so what is asserted is
 * the timeout each call is made with.
 */
import { describe, expect, it, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import type { ConnectionPool } from "../pool";

vi.mock("@datatorag-mcp/config", async (orig) => ({
  ...(await orig<typeof import("@datatorag-mcp/config")>()),
  getEnv: () => ({ GATEWAY_BASE_URL: "https://gw.example.test" }),
}));
vi.mock("../mcp-server", async (orig) => ({
  ...(await orig<typeof import("../mcp-server")>()),
  createMcpServer: vi.fn(() => ({ marker: "server" })),
}));
const callTool = vi.fn(async () => ({ content: [{ type: "text", text: "ok" }] }));
vi.mock("../in-process-client", () => ({
  connectInProcess: vi.fn(async () => ({ callTool, close: vi.fn(), listTools: vi.fn() })),
}));

const { createRunnerClient } = await import("./execute");
const { CROSSING_CALL_TIMEOUT_MS, TRANSFER_TIMEOUT_MS } = await import("../file-crossing");

describe("the runner's client", () => {
  it("gives a call that moves a file the timeout that outlasts a crossing's deadline", async () => {
    const client = await createRunnerClient({} as Database, {} as ConnectionPool, "user-1", "run-1");
    await client.callTool("gws-mcp__drive_upload_file", { file: { type: "upload", upload_id: "u" } });
    expect(callTool).toHaveBeenCalledWith(
      { name: "gws-mcp__drive_upload_file", arguments: { file: { type: "upload", upload_id: "u" } } },
      undefined,
      { timeout: CROSSING_CALL_TIMEOUT_MS }
    );
    expect(CROSSING_CALL_TIMEOUT_MS).toBeGreaterThan(TRANSFER_TIMEOUT_MS);
  });

  it("leaves every other call on the SDK's default", async () => {
    const client = await createRunnerClient({} as Database, {} as ConnectionPool, "user-1", "run-1");
    await client.callTool("gws-mcp__gmail_search", { query: "x" });
    expect(callTool).toHaveBeenLastCalledWith({ name: "gws-mcp__gmail_search", arguments: { query: "x" } }, undefined, undefined);
  });
});
