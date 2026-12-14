/**
 * Ruled 2026-12-14, end to end: an answer too large for one call does not
 * count against the user's plan, on any tool, gws_run included, and the
 * analytics event says why with the fixed code `response_too_large`.
 *
 * The plugin's REAL MCP server answers the call, against a stubbed fetch
 * whose answer is over the transport's limit; the gateway's REAL
 * `pluginFailureOf`, `classifyOutcome` and `failureReasonOf` then read its
 * result, exactly as the CallTool dispatch and `track.ts` do. Before the
 * ruling the plugin reported this as `refused`, which is metered, and this
 * test failed.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { classifyOutcome, failureReasonOf, pluginFailureOf } from "./classify";

const REPO_ROOT = path.resolve(__dirname, "../../../../..");
const plugin = (file: string) => pathToFileURL(path.join(REPO_ROOT, "plugins/gws-mcp/src", file)).href;

type Server = { connect: (t: unknown) => Promise<void> };
let createMcpServer: (client: unknown) => Server;
let GwsClient: new (o: { accessToken: string }) => unknown;
let MAX_RESPONSE_BYTES: number;

beforeAll(async () => {
  // Imported by a computed URL, as classify.gws-unreadable.test.ts does, so
  // the gateway's typecheck does not follow into the plugin.
  ({ createMcpServer } = await import(/* @vite-ignore */ plugin("create-server.ts")));
  ({ GwsClient } = await import(/* @vite-ignore */ plugin("gws-client.ts")));
  ({ MAX_RESPONSE_BYTES } = await import(/* @vite-ignore */ plugin("google-api/direct-transport.ts")));
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** `name` through the plugin, every Google answer over the size limit. */
async function callTooLarge(name: string, args: Record<string, unknown>) {
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async () => new Response("{}", { status: 200, headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) } })
  );
  const server = createMcpServer(new GwsClient({ accessToken: "fixture-bearer-not-a-real-token" }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return mcp.callTool({ name, arguments: args });
}

describe("an answer too large for one call is an error that is not metered", () => {
  it.each([
    ["drive_read_file", { file_id: "f" }],
    ["docs_get", { document_id: "d" }],
    ["slides_get", { presentation_id: "p" }],
    ["sheets_get_metadata", { spreadsheet_id: "s" }],
    ["gmail_list_labels", {}],
    ["gws_run", { service: "tasks", resource: "tasklists", method: "list" }],
  ])("%s", async (tool, args) => {
    const result = await callTooLarge(tool, args);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(`larger than ${MAX_RESPONSE_BYTES} bytes`);
    const failure = pluginFailureOf(result);
    expect(
      classifyOutcome({ thrown: false, isError: true, source: "mcp", toolName: `gws-mcp__${tool}`, failure })
    ).toEqual({ status: "server_error", meter: false });
    expect(failureReasonOf(failure)).toBe("response_too_large");
  });
});
