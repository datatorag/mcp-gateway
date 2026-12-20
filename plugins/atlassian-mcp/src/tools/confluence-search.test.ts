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
 * query Confluence rejected, whose cause Atlassian's message names, and a
 * 404 is read against the site list Atlassian returned
 * for the token, which says per site whether the grant reaches Confluence.
 * Atlassian's own answer follows the words in every case. The bodies are in
 * confluence-search.fixtures.json, each saying how it was obtained. */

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
/** What an answer relays: Atlassian's own `message` from the body, else the
 * body text. Never our request line, which carries the CQL. */
const raw = (_status: number, body: unknown) => {
  const message = (body as { message?: unknown }).message;
  return `(Atlassian: ${typeof message === "string" ? message : JSON.stringify(body)})`;
};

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

  // Three 400s recorded from Atlassian, for three different causes. Atlassian's
  // message names the cause, so ours says only that the query was rejected.
  it.each([
    ["cql_400", "Missing closing parenthesis near field (()"],
    ["cql_400_unknown_field", "No field exists with the name: 'foo' Did you mean one of : favorite, filesize, favourite, fileExtension"],
    ["cql_400_bad_value", "Could not parse cql : "],
  ] as const)("%s: says Confluence rejected the CQL query, then Atlassian's message", async (key, message) => {
    atlassian(F.sites_confluence, F[key]);
    const res = await search(CQL);
    const text = res.content[0].text;
    expect(res.isError).toBe(true);
    expect(text).toBe("Error: Confluence rejected the CQL query, so nothing was searched. " + raw(400, F[key].body));
    expect(text.indexOf(`BadRequestException: ${message}`)).toBeGreaterThan(text.indexOf("Confluence rejected the CQL query"));
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "http", status: 400 });
  });

  // A 400 whose cause is not the CQL (a refused limit, or words that only
  // look like a CQL complaint) is not called a rejected query.
  it.each([
    ["a refused limit", "com.atlassian.confluence.api.service.exceptions.api.BadRequestException: Limit must be a positive number"],
    ["a near miss on the parse words", "com.atlassian.confluence.api.service.exceptions.api.BadRequestException: Could not parse limit"],
    ["the words without Atlassian's exception kind", "Could not parse cql : "],
  ])("a 400 for %s says Confluence refused the search, then Atlassian's cause", async (_label, message) => {
    const body = { statusCode: 400, data: { authorized: true, valid: true, errors: [], successful: true }, message };
    atlassian(F.sites_confluence, { status: 400, body });
    const res = await search(CQL);
    expect(res.content[0].text).toBe("Error: Confluence refused the search. " + raw(400, body));
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "http", status: 400 });
  });

  it("keeps Atlassian's cause after a long CQL query: the cap counts only Atlassian's message", async () => {
    atlassian(F.sites_confluence, F.cql_400_unknown_field);
    const long = `type = page AND title ~ "${"q".repeat(400)}" AND foo = bar`;
    const text = (await search(long)).content[0].text;
    expect(text).toBe(
      "Error: Confluence rejected the CQL query, so nothing was searched. (Atlassian: " +
        "com.atlassian.confluence.api.service.exceptions.api.BadRequestException: No field exists with the name: 'foo' " +
        "Did you mean one of : favorite, filesize, favourite, fileExtension)"
    );
  });

  it("relays the body text when Atlassian's body has no message", async () => {
    atlassian(F.sites_confluence, { status: 400, body: { statusCode: 400, reason: "Bad Request" } });
    expect((await search(CQL)).content[0].text).toBe(
      'Error: Confluence refused the search. (Atlassian: {"statusCode":400,"reason":"Bad Request"})'
    );
  });

  it("caps the relayed Atlassian text at 500 characters with an ellipsis, keeping the frame", async () => {
    const message = `com.atlassian.confluence.api.service.exceptions.api.BadRequestException: Could not parse cql : ${"x".repeat(2000)}`;
    atlassian(F.sites_confluence, { status: 400, body: { statusCode: 400, message } });
    const text = (await search(CQL)).content[0].text;
    const lead = "Error: Confluence rejected the CQL query, so nothing was searched. (Atlassian: ";
    expect(text.startsWith(lead)).toBe(true);
    expect(text.endsWith("\u2026)")).toBe(true);
    expect(text.length).toBe(lead.length + 500 + "\u2026)".length);
  });

  // A 404 is worded beyond itself only when the site list POSITIVELY shows
  // Confluence on another site this connection reaches and not on the site
  // the connector called. Every other 404 gets the plain words.
  const PLAIN = (site: string) =>
    `Error: Atlassian answered 404 for the Confluence search path on ${site}. ` + raw(404, F.router_404.body);

  it("names the other site when the list shows Confluence there and not on the site called", async () => {
    atlassian(F.sites_jira_first_then_confluence, F.router_404);
    const res = await search(CQL);
    expect(res.content[0].text).toBe(
      "Error: This connection has no Confluence access on Site name 2 (https://your-domain2.atlassian.net). " +
        "Site name 1 (https://your-domain1.atlassian.net), another site it reaches, has Confluence; " +
        "this connector calls only the first site Atlassian lists. " +
        raw(404, F.router_404.body)
    );
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "http", status: 404 });
  });

  it("names only the first other site with Confluence", async () => {
    const two = F.sites_jira_first_then_confluence.body as Array<Record<string, unknown>>;
    const third = { ...two[1], id: "third-site-id", name: "Site name 3", url: "https://your-domain3.atlassian.net" };
    atlassian({ body: [...two, third] }, F.router_404);
    const text = (await search(CQL)).content[0].text;
    expect(text).toContain("Site name 1 (https://your-domain1.atlassian.net), another site it reaches");
    expect(text).not.toContain("Site name 3");
  });

  it("gives a site with no Confluence scope and no other site the plain words", async () => {
    atlassian(F.sites_jira_only, F.router_404);
    expect((await search(CQL)).content[0].text).toBe(PLAIN("Site name (https://your-domain.atlassian.net)"));
  });

  it("gives a site the list shows with Confluence the plain words", async () => {
    atlassian(F.sites_confluence, F.router_404);
    expect((await search(CQL)).content[0].text).toBe(PLAIN("Site name (https://your-domain.atlassian.net)"));
  });

  it("gives the plain words when the list carries no scopes for the site called, even with another Confluence site", async () => {
    const other = (F.sites_jira_first_then_confluence.body as Array<Record<string, unknown>>)[1];
    const bare = { body: [{ id: "site-called", name: "Site name", url: "https://your-domain.atlassian.net" }, other] };
    atlassian(bare, F.router_404);
    expect((await search(CQL)).content[0].text).toBe(PLAIN("Site name (https://your-domain.atlassian.net)"));
  });

  it("gives the plain words when the list carries no scopes at all", async () => {
    const bare = { body: [{ id: "1324a887-45db-1bf4-1e99-ef0ff456d421", name: "Site name", url: "https://your-domain.atlassian.net" }] };
    atlassian(bare, F.router_404);
    expect((await search(CQL)).content[0].text).toBe(PLAIN("Site name (https://your-domain.atlassian.net)"));
  });

  it("leaves any other refusal as it was", async () => {
    atlassian(F.sites_confluence, { status: 403, body: { message: "forbidden" } });
    const res = await search(CQL);
    expect(res.content[0].text).toBe(
      `Error: Confluence v1 GET /search?cql=${encodeURIComponent(CQL)}&limit=25&expand=content.version failed (403): {"message":"forbidden"}`
    );
  });

  // The site lookup (accessible-resources) is not the search: its failure is
  // answered exactly as before, and nothing else is asked.
  it.each([400, 404])("leaves a site lookup %i as it was, and makes no other request", async (status) => {
    const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      sent.push(String(input));
      return new Response("{}", { status, statusText: status === 400 ? "Bad Request" : "Not Found" });
    });
    const res = await search(CQL);
    expect(res.content[0].text).toBe(
      `Error: Failed to resolve Atlassian cloud ID: ${status} ${status === 400 ? "Bad Request" : "Not Found"}`
    );
    expect(sent).toEqual(["https://api.atlassian.com/oauth/token/accessible-resources"]);
  });
});
