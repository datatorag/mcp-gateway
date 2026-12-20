import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../create-server.js";
import { AtlassianClient } from "../atlassian-client.js";
import { ERROR_META_KEY } from "../error-meta.js";

/* SCRUM-536: confluence_search passed Atlassian's raw refusal through. Its
 * refusals are now told apart by Atlassian's own answer: a 400 is a CQL
 * query Confluence cannot parse (the only 400 Atlassian's reference lists
 * for this path), and a 404 is read against the site list Atlassian returned
 * for the token, which says per site whether the grant reaches Confluence.
 * Atlassian's own answer follows the words in every case. The bodies are in
 * confluence-search.fixtures.json, each saying how it was obtained.
 *
 * V1 CQL search stays the path: Atlassian's current OpenAPI document marks
 * GET /wiki/rest/api/search as not deprecated (fourteen other v1 operations
 * are), and the v2 document has no CQL search at all. */

const here = path.dirname(fileURLToPath(import.meta.url));
type Fixture = { status?: number; body: unknown };
const F = JSON.parse(readFileSync(path.join(here, "confluence-search.fixtures.json"), "utf8")) as Record<string, Fixture>;

const TOKEN = "fixture-bearer-not-a-real-token";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Atlassian answers the site list with `sites` and the search with `search`. */
function atlassian(sites: Fixture, search: Fixture) {
  const sent: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    sent.push(url);
    if (url.endsWith("/oauth/token/accessible-resources")) return json(sites.body);
    if (url.includes("/wiki/rest/api/search")) return json(search.body, search.status);
    return json({ message: "unexpected" }, 500);
  });
  return sent;
}

type Result = { isError?: boolean; content: Array<{ text: string }>; _meta?: Record<string, unknown> };

async function search(cql: string): Promise<Result> {
  const server = createMcpServer(new AtlassianClient({ accessToken: TOKEN }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return (await mcp.callTool({ name: "confluence_search", arguments: { cql } })) as Result;
}

afterEach(() => {
  vi.restoreAllMocks();
});

const CQL = "type = page AND lastmodified > now(\"-7d\") AND contributor = currentUser()";
const raw = (status: number, body: unknown) =>
  `(Atlassian: Confluence v1 GET /search?cql=${encodeURIComponent(CQL)}&limit=25&expand=content.version failed (${status}): ${JSON.stringify(body)})`;

describe("confluence_search refusals, by Atlassian's own answer (SCRUM-536)", () => {
  it("answers a successful search exactly as before, with no extra request", async () => {
    const sent = atlassian(F.sites_confluence, F.search_ok);
    const res = await search(CQL);
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0].text)).toEqual([
      { id: "123", title: "Onboarding", version: 4, link: "https://example.atlassian.net/wiki/spaces/ENG/pages/123/Onboarding" },
    ]);
    expect(sent).toHaveLength(2);
  });

  it("names a CQL query Confluence cannot parse, and keeps Atlassian's answer", async () => {
    atlassian(F.sites_confluence, F.cql_400);
    const res = await search(CQL);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toBe(
      "Error: Confluence could not parse the CQL query, so nothing was searched: Atlassian answers 400 to a query it cannot parse. " +
        raw(400, F.cql_400.body)
    );
    // The body observed live: Atlassian's own message follows our sentence.
    const ours = res.content[0].text.indexOf("Confluence could not parse the CQL query");
    const theirs = res.content[0].text.indexOf("BadRequestException: Missing closing parenthesis near field (()");
    expect(ours).toBeGreaterThan(-1);
    expect(theirs).toBeGreaterThan(ours);
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "http", status: 400 });
  });

  it("says the site has no Confluence when Atlassian lists no Confluence access for it", async () => {
    atlassian(F.sites_jira_only, F.router_404);
    const res = await search(CQL);
    expect(res.content[0].text).toBe(
      "Error: The Atlassian site Site name (https://your-domain.atlassian.net) has no Confluence for this connection: " +
        "Atlassian lists no Confluence access for it, so there is no Confluence to search. " +
        raw(404, F.router_404.body)
    );
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "http", status: 404 });
  });

  it("names the other site when Confluence is on a site this connection reaches but does not call", async () => {
    atlassian(F.sites_jira_first_then_confluence, F.router_404);
    const res = await search(CQL);
    expect(res.content[0].text).toBe(
      "Error: The Atlassian site Site name 2 (https://your-domain2.atlassian.net) has no Confluence for this connection: " +
        "Atlassian lists no Confluence access for it, so there is no Confluence to search. " +
        "Site name 1 (https://your-domain1.atlassian.net), another site this connection reaches, has Confluence; " +
        "this connector calls only the first site Atlassian lists. " +
        raw(404, F.router_404.body)
    );
  });

  it("does not claim a missing Confluence on a site Atlassian lists with Confluence access", async () => {
    atlassian(F.sites_confluence, F.router_404);
    const res = await search(CQL);
    expect(res.content[0].text).toBe(
      "Error: Atlassian answered 404 for the Confluence search path on Site name (https://your-domain.atlassian.net), " +
        "a site it lists with Confluence access. " +
        raw(404, F.router_404.body)
    );
  });

  it("does not claim anything about Confluence when the site list carries no scopes", async () => {
    const bare = { body: [{ id: "1324a887-45db-1bf4-1e99-ef0ff456d421", name: "Site name", url: "https://your-domain.atlassian.net" }] };
    atlassian(bare, F.router_404);
    const res = await search(CQL);
    expect(res.content[0].text).toBe(
      "Error: Atlassian answered 404 for the Confluence search path on Site name (https://your-domain.atlassian.net). " +
        raw(404, F.router_404.body)
    );
  });

  it("leaves any other refusal as it was", async () => {
    atlassian(F.sites_confluence, { status: 403, body: { message: "forbidden" } });
    const res = await search(CQL);
    expect(res.content[0].text).toBe(
      `Error: Confluence v1 GET /search?cql=${encodeURIComponent(CQL)}&limit=25&expand=content.version failed (403): {"message":"forbidden"}`
    );
  });
});
