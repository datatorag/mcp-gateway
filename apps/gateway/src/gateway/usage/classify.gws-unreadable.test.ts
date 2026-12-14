/**
 * GWS step 1, item 1, end to end: a file drive_read_file does not read (a
 * PDF, markdown, an Office file whose conversion failed) is a tool error,
 * and it does not count against the user's plan.
 *
 * The plugin's REAL MCP server answers the call, against a stubbed fetch
 * that answers what Google answers; the gateway's REAL `pluginFailureOf` and
 * `classifyOutcome` then read its result, exactly as the CallTool dispatch
 * does. A plugin that reported the refusal as the caller's own (`refused`)
 * would be metered, and this test would fail.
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

beforeAll(async () => {
  // Imported by a computed URL, as the send-guard tests import a plugin, so
  // the gateway's typecheck does not follow into it.
  ({ createMcpServer } = await import(/* @vite-ignore */ plugin("create-server.ts")));
  ({ GwsClient } = await import(/* @vite-ignore */ plugin("gws-client.ts")));
});
afterEach(() => {
  vi.restoreAllMocks();
});

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** drive_read_file through the plugin, Google answering by request. */
async function readFile(respond: (url: URL, method: string) => Response) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => respond(new URL(String(input)), init?.method ?? "GET"));
  const server = createMcpServer(new GwsClient({ accessToken: "fixture-bearer-not-a-real-token" }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return mcp.callTool({ name: "drive_read_file", arguments: { file_id: "file-1" } });
}

/** What the dispatch records for the result. */
const outcome = (result: unknown) =>
  classifyOutcome({
    thrown: false,
    isError: (result as { isError?: boolean }).isError,
    source: "mcp",
    toolName: "gws-mcp__drive_read_file",
    failure: pluginFailureOf(result),
  });

describe("a file drive_read_file does not read is an error that is not metered", () => {
  it.each([
    ["a PDF", "application/pdf"],
    ["markdown", "text/markdown"],
  ])("%s", async (_, mimeType) => {
    const result = await readFile(() => json({ name: "f", mimeType }));
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("file_download_link");
    expect(outcome(result)).toEqual({ status: "server_error", meter: false });
    // The analytics event's failure_reason, a fixed code.
    expect(failureReasonOf(pluginFailureOf(result))).toBe("unsupported_type");
  });

  it("an Office file whose conversion failed", async () => {
    const result = await readFile((url, method) =>
      method === "POST" && url.pathname.endsWith("/copy")
        ? json({ error: { code: 400, message: "Conversion failed.", status: "INVALID_ARGUMENT" } }, 400)
        : json({ name: "Budget.xlsx", mimeType: XLSX })
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("could not convert");
    expect(outcome(result)).toEqual({ status: "server_error", meter: false });
    expect(failureReasonOf(pluginFailureOf(result))).toBe("unsupported_type");
  });

  it("a file it reads is still a metered success", async () => {
    const result = await readFile((url) =>
      url.searchParams.get("alt") === "media" ? new Response("hello") : json({ name: "a.txt", mimeType: "text/plain" })
    );
    expect(result.isError).toBeFalsy();
    expect(outcome(result)).toEqual({ status: "success", meter: true });
    expect(failureReasonOf(pluginFailureOf(result))).toBeNull();
  });
});
