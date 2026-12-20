/**
 * SCRUM-536, end to end: the three provider refusals the plugins now word,
 * through each plugin's REAL MCP server against a stubbed fetch, then the
 * gateway's REAL `pluginFailureOf`, `classifyOutcome` and `failureReasonOf`,
 * exactly as the CallTool dispatch and `track.ts` read a result.
 *
 * Ruled by HQ: a Google account with no Gmail can never serve the call, so
 * it is in the class of not-connected, a user error that is not metered, and
 * the event says why with `no_mailbox`. The Confluence and Docs refusals stay
 * what they were, metered user errors with no failure reason: one is pinned
 * for each.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { classifyOutcome, failureReasonOf, pluginFailureOf } from "./classify";

const REPO_ROOT = path.resolve(__dirname, "../../../../..");
const from = (slug: string, file: string) => pathToFileURL(path.join(REPO_ROOT, "plugins", slug, "src", file)).href;

type Server = { connect: (t: unknown) => Promise<void> };
let gwsServer: (client: unknown, context?: unknown) => Server;
let GwsClient: new (o: { accessToken: string }) => unknown;
let atlassianServer: (client: unknown) => Server;
let AtlassianClient: new (o: { accessToken: string }) => unknown;

beforeAll(async () => {
  // Imported by a computed URL, as classify.gws-too-large.test.ts does, so
  // the gateway's typecheck does not follow into the plugins.
  ({ createMcpServer: gwsServer } = await import(/* @vite-ignore */ from("gws-mcp", "create-server.ts")));
  ({ GwsClient } = await import(/* @vite-ignore */ from("gws-mcp", "gws-client.ts")));
  ({ createMcpServer: atlassianServer } = await import(/* @vite-ignore */ from("atlassian-mcp", "create-server.ts")));
  ({ AtlassianClient } = await import(/* @vite-ignore */ from("atlassian-mcp", "atlassian-client.ts")));
});
afterEach(() => {
  vi.restoreAllMocks();
});

const TOKEN = "fixture-bearer-not-a-real-token";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

async function call(server: Server, name: string, args: Record<string, unknown>) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return mcp.callTool({ name, arguments: args });
}

function classified(tool: string, result: unknown) {
  const failure = pluginFailureOf(result);
  return {
    ...classifyOutcome({ thrown: false, isError: true, source: "mcp", toolName: tool, failure }),
    failureReason: failureReasonOf(failure),
  };
}

describe("provider refusals, as the gateway meters them (SCRUM-536)", () => {
  it.each([
    ["gmail_search", { query: "in:inbox" }],
    ["gmail_list_drafts", {}],
  ])("%s on a Google account with no Gmail: a user error, not metered, failure_reason no_mailbox", async (tool, args) => {
    const body = "Mail service not enabled";
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({ error: { code: 400, message: body, errors: [{ message: body, domain: "global", reason: "failedPrecondition" }], status: "FAILED_PRECONDITION" } }, 400)
    );
    const result = await call(gwsServer(new GwsClient({ accessToken: TOKEN }), { account: "someone@example.com" }), tool, args);
    expect(result.isError).toBe(true);
    expect(classified(`gws-mcp__${tool}`, result)).toEqual({ status: "user_error", meter: false, failureReason: "no_mailbox" });
  });

  it("docs_batch_update with a field in the wrong place stays a metered user error", async () => {
    const message = "Invalid JSON payload received. Unknown name \"matchCase\" at 'requests[0].replace_all_text': Cannot find field.";
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ error: { code: 400, message, status: "INVALID_ARGUMENT" } }, 400));
    const result = await call(gwsServer(new GwsClient({ accessToken: TOKEN })), "docs_batch_update", {
      document_id: "doc-1",
      requests: [{ replaceAllText: { containsText: { text: "a" }, matchCase: true, replaceText: "b" } }],
    });
    expect(JSON.stringify(result.content)).toContain("matchCase belongs at replaceAllText.containsText.matchCase");
    expect(classified("gws-mcp__docs_batch_update", result)).toEqual({ status: "user_error", meter: true, failureReason: null });
  });

  it("confluence_search with a rejected CQL stays a metered user error", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).endsWith("/oauth/token/accessible-resources")) {
        return json([{ id: "site-1", name: "Site name", url: "https://your-domain.atlassian.net", scopes: ["search:confluence"] }]);
      }
      return json(
        {
          statusCode: 400,
          data: { authorized: true, valid: true, errors: [], successful: true },
          message: "com.atlassian.confluence.api.service.exceptions.api.BadRequestException: Could not parse cql : ",
        },
        400
      );
    });
    const result = await call(atlassianServer(new AtlassianClient({ accessToken: TOKEN })), "confluence_search", { cql: "type=page AND (((" });
    expect(JSON.stringify(result.content)).toContain("Confluence rejected the CQL query");
    expect(classified("atlassian-mcp__confluence_search", result)).toEqual({ status: "user_error", meter: true, failureReason: null });
  });
});
