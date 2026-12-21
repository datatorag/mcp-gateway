import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./create-server.js";
import { AtlassianClient } from "./atlassian-client.js";
import { ERROR_META_KEY, errorMetaFor } from "./error-meta.js";

/* What a failed call says about whose failure it was (SCRUM-154), through the
 * MCP server the way the gateway calls it, against a stubbed fetch that
 * answers what Atlassian answers. The gateway meters on this field. */

const CLOUD = "cloud-1";
const JIRA = `https://api.atlassian.com/ex/jira/${CLOUD}/rest/api/3`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** The site lookup answers; the issue read answers `issue()`. */
function jira(issue: () => Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/token/accessible-resources")) {
        return json([{ id: CLOUD, name: "example", url: "https://example.atlassian.net" }]);
      }
      if (url.startsWith(`${JIRA}/issue/PROJ-1`)) return issue();
      throw new Error(`unexpected ${url}`);
    })
  );
}

async function getIssue(client = new AtlassianClient({ accessToken: "t" })) {
  const server = createMcpServer(client);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return (await mcp.callTool({ name: "jira_get_issue", arguments: { issue_key: "PROJ-1" } })) as {
    isError?: boolean;
    _meta?: Record<string, unknown>;
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a failed call names its kind in _meta", () => {
  it.each([400, 403, 404, 429, 500, 503])("Jira's %i is an http error with its status", async (status) => {
    jira(() => json({ errorMessages: ["no"] }, status));
    const res = await getIssue();
    expect(res.isError).toBe(true);
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "http", status });
  });

  it("a site lookup Atlassian refused keeps its status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 401, statusText: "Unauthorized" })));
    const res = await getIssue();
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "http", status: 401 });
  });

  it("a connection that failed is unreachable", async () => {
    jira(() => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    });
    const res = await getIssue();
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "unreachable" });
  });

  it("a read whose fetch rejects says no answer came back, in the words the other plugins use", async () => {
    jira(() => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    });
    const res = (await getIssue()) as { isError?: boolean; content?: Array<{ text?: string }>; _meta?: Record<string, unknown> };
    expect(res.isError).toBe(true);
    expect(res.content?.[0]?.text).toBe(
      "Error: No answer came back from Atlassian for GET /issue/PROJ-1 (ECONNREFUSED). It was not sent again."
    );
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "unreachable" });
  });

  it("a site lookup whose fetch rejects says the same, and is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      })
    );
    const res = (await getIssue()) as { content?: Array<{ text?: string }>; _meta?: Record<string, unknown> };
    expect(res.content?.[0]?.text).toBe(
      "Error: No answer came back from Atlassian for GET /oauth/token/accessible-resources (TypeError). It was not sent again."
    );
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "unreachable" });
  });

  it("a write whose fetch rejects says the change may or may not have been applied", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/oauth/token/accessible-resources")) {
          return json([{ id: CLOUD, name: "example", url: "https://example.atlassian.net" }]);
        }
        throw new TypeError("fetch failed");
      })
    );
    const error = await new AtlassianClient({ accessToken: "t" })
      .jiraPost("/issue/PROJ-1/comment?expand=renderedBody", { body: "x" })
      .then(
        () => null,
        (e: Error) => e
      );
    expect(error?.message).toBe(
      "No answer came back from Atlassian for POST /issue/PROJ-1/comment (TypeError). The change may or may not have been applied; it was not sent again."
    );
    expect(errorMetaFor(error)).toEqual({ kind: "unreachable" });
  });

  it("names the failure by its code or class, never its message, which can echo the URL and its query", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to parse URL from https://api.example.test/search?jql=private-words");
      })
    );
    const error = await new AtlassianClient({ accessToken: "t" }).jiraGet("/search/jql?jql=private-words").then(
      () => null,
      (e: Error) => e
    );
    expect(error?.message).toBe(
      "No answer came back from Atlassian for GET /oauth/token/accessible-resources (TypeError). It was not sent again."
    );
    expect(error?.message).not.toContain("private-words");
  });

  it("a write whose answer was cut off after a 2xx says the change may or may not have been applied", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/oauth/token/accessible-resources")) {
          return json([{ id: CLOUD, name: "example", url: "https://example.atlassian.net" }]);
        }
        const body = new ReadableStream({
          start(controller) {
            controller.error(Object.assign(new TypeError("terminated"), { cause: { code: "UND_ERR_SOCKET" } }));
          },
        });
        return new Response(body, { status: 201 });
      })
    );
    const error = await new AtlassianClient({ accessToken: "t" })
      .jiraPost("/issue/PROJ-1/comment", { body: "x" })
      .then(
        () => null,
        (e: Error) => e
      );
    expect(error?.message).toBe(
      "No answer came back from Atlassian for POST /issue/PROJ-1/comment (UND_ERR_SOCKET). The change may or may not have been applied; it was not sent again."
    );
    expect(errorMetaFor(error)).toEqual({ kind: "unreachable" });
  });

  it("a call with no token is the plugin's own refusal", async () => {
    const res = await getIssue(new AtlassianClient());
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "refused" });
  });

  it("a tool this plugin does not serve is unknown_tool", async () => {
    const server = createMcpServer(new AtlassianClient({ accessToken: "t" }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(a), mcp.connect(b)]);
    const res = (await mcp.callTool({ name: "not_a_tool", arguments: {} })) as { _meta?: Record<string, unknown> };
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "unknown_tool" });
  });
});

describe("errorMetaFor", () => {
  it("a runtime error is a crash", () => {
    expect(errorMetaFor(new ReferenceError("x is not defined"))).toEqual({ kind: "crash" });
    expect(errorMetaFor(undefined)).toEqual({ kind: "crash" });
  });
});
