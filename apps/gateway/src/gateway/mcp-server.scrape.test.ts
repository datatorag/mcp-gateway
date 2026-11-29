/**
 * The scrape built-ins through a real MCP client (SCRUM-510).
 *
 * What the dispatch owes them: served to admins only, and only while their
 * token and host hash key are configured (neither listed nor callable
 * otherwise, nothing half on); kept out of an unattended session; one
 * metered event per scrape, with its own failure statement read so a
 * failure on our side or Apify's is not charged to the user; and the usage
 * event carries the tool, the outcome, latency and size, never the address.
 * The scrape itself is stubbed here; it has its own suite (scrape/run.test.ts).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const trackToolCall = vi.fn().mockResolvedValue(undefined);
vi.mock("./track", () => ({
  trackToolCall: (...args: unknown[]) => trackToolCall(...args),
  trackSkillSearched: vi.fn().mockResolvedValue(undefined),
  trackSkillApplied: vi.fn().mockResolvedValue(undefined),
  trackSkillEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./mcp-analytics", () => ({ trackMcpToolsListed: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./connected-accounts", () => ({ listConnectedAccounts: vi.fn().mockResolvedValue([]) }));
vi.mock("./connected-services", () => ({ listConnectedServiceIds: vi.fn().mockResolvedValue(new Set<string>()) }));
vi.mock("./user-tools", () => ({
  listUserToolRows: vi.fn().mockResolvedValue([]),
  buildPluginServerUrl: () => "http://127.0.0.1:40000/mcp",
  callPluginToolOnce: vi.fn(),
}));
const checkCallAllowance = vi.fn();
vi.mock("./billing/enforce", () => ({ checkCallAllowance: (...a: unknown[]) => checkCallAllowance(...a) }));
const isAdmin = vi.fn();
vi.mock("./admin", () => ({ isAdmin: (...a: unknown[]) => isAdmin(...a) }));

const runScrapeTool = vi.fn();
const scrapeResult = vi.fn();
vi.mock("./scrape/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./scrape/run")>()),
  runScrapeTool: (...a: unknown[]) => runScrapeTool(...a),
  scrapeResult: (...a: unknown[]) => scrapeResult(...a),
}));

import { createMcpServer } from "./mcp-server";
import { classifyOutcome, PLUGIN_ERROR_META_KEY } from "./usage/classify";
import type { ConnectionPool } from "./pool";

const dbMock = {} as unknown as Database;
const poolMock = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;
const TOKEN = "fake-scrape-token-for-tests";
const PAGE = "https://pages.example.org/private-looking-path";
const SCRAPE_TOOLS = ["scrape_fetch", "scrape_result"];

async function connectedClient(opts?: { unattended?: boolean }) {
  const server = createMcpServer("user-1", dbMock, poolMock, opts);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const listed = async (client: Client) => (await client.listTools()).tools;
const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content ?? []).map((c) => c.text).join("\n");

beforeEach(() => {
  vi.clearAllMocks();
  isAdmin.mockResolvedValue(true);
  checkCallAllowance.mockResolvedValue({ allowed: true });
  vi.stubEnv("APIFY_API_TOKEN", TOKEN);
  vi.stubEnv("SCRAPE_HOST_HASH_KEY", "k".repeat(64));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the scrape built-ins: who is served them", () => {
  it("an admin is served both when configured, scrape_fetch as a write and scrape_result as a read", async () => {
    const tools = await listed(await connectedClient());
    const fetch = tools.find((t) => t.name === "scrape_fetch");
    const result = tools.find((t) => t.name === "scrape_result");
    expect(fetch?.annotations).toEqual({ readOnlyHint: false });
    expect(result?.annotations).toEqual({ readOnlyHint: true });
    expect(Object.keys((fetch!.inputSchema as { properties: object }).properties).sort()).toEqual(["links", "max_chars", "render", "url", "wait_for"]);
  });

  it.each([
    ["the token", "APIFY_API_TOKEN"],
    ["the host hash key", "SCRAPE_HOST_HASH_KEY"],
  ])("without %s, neither is listed nor callable, even for an admin", async (_what, key) => {
    vi.stubEnv(key, "");
    const client = await connectedClient();
    const names = (await listed(client)).map((t) => t.name);
    for (const name of SCRAPE_TOOLS) expect(names).not.toContain(name);
    const call = await client.callTool({ name: "scrape_fetch", arguments: { url: PAGE } });
    const made = await client.callTool({ name: "zz_never_registered_probe", arguments: {} });
    // The answer a name nobody registered gets, not a scrape refusal.
    expect(textOf(call).replace("scrape_fetch", "NAME")).toBe(textOf(made).replace("zz_never_registered_probe", "NAME"));
    expect(runScrapeTool).not.toHaveBeenCalled();
  });

  it("a non-admin is neither listed them nor able to call them", async () => {
    isAdmin.mockResolvedValue(false);
    const client = await connectedClient();
    const names = (await listed(client)).map((t) => t.name);
    for (const name of SCRAPE_TOOLS) expect(names).not.toContain(name);
    await client.callTool({ name: "scrape_fetch", arguments: { url: PAGE } });
    await client.callTool({ name: "scrape_result", arguments: { handle: "x" } });
    expect(runScrapeTool).not.toHaveBeenCalled();
    expect(scrapeResult).not.toHaveBeenCalled();
  });

  it("an unattended session (a skill run) is served neither", async () => {
    const client = await connectedClient({ unattended: true });
    const names = (await listed(client)).map((t) => t.name);
    for (const name of SCRAPE_TOOLS) expect(names).not.toContain(name);
    await client.callTool({ name: "scrape_fetch", arguments: { url: PAGE } });
    expect(runScrapeTool).not.toHaveBeenCalled();
  });
});

describe("the scrape built-ins: what a call records", () => {
  it("a scrape is one metered call, its usage event carries no address and no token", async () => {
    runScrapeTool.mockResolvedValue({ content: [{ type: "text", text: '{"title":"A page"}\n\nThe text.' }] });
    const client = await connectedClient();
    await client.callTool({ name: "scrape_fetch", arguments: { url: PAGE } });
    expect(runScrapeTool).toHaveBeenCalledTimes(1);
    expect(checkCallAllowance).toHaveBeenCalledTimes(1);
    expect(trackToolCall).toHaveBeenCalledTimes(1);
    const event = trackToolCall.mock.calls[0]![1];
    expect(event).toMatchObject({
      toolName: "scrape_fetch",
      errorMessage: null,
      latencyMs: expect.any(Number),
      responseSizeBytes: expect.any(Number),
      outcome: expect.objectContaining({ builtin: true, meteredBuiltin: true, isError: false }),
    });
    expect(classifyOutcome(event.outcome)).toEqual({ status: "success", meter: true });
    const serialised = JSON.stringify(event);
    expect(serialised).not.toContain("pages.example.org");
    expect(serialised).not.toContain(TOKEN);
  });

  it("the actor's refusal is the user's own error, metered, and its stored words carry no address", async () => {
    runScrapeTool.mockResolvedValue({
      content: [{ type: "text", text: "That address is not a public web address, so it was not fetched. Refused: not-a-public-address." }],
      isError: true,
    });
    const client = await connectedClient();
    await client.callTool({ name: "scrape_fetch", arguments: { url: PAGE } });
    const event = trackToolCall.mock.calls[0]![1];
    expect(classifyOutcome(event.outcome)).toEqual({ status: "user_error", meter: true });
    expect(JSON.stringify(event)).not.toContain("pages.example.org");
  });

  it("a failure on our side or Apify's is not charged to the user", async () => {
    runScrapeTool.mockResolvedValue({
      content: [{ type: "text", text: "Our scraping provider, Apify, did not answer. Try again in a moment." }],
      isError: true,
      _meta: { [PLUGIN_ERROR_META_KEY]: { kind: "unreachable" } },
    });
    const client = await connectedClient();
    const result = await client.callTool({ name: "scrape_fetch", arguments: { url: PAGE } });
    expect(result.isError).toBe(true);
    const event = trackToolCall.mock.calls[0]![1];
    expect(classifyOutcome(event.outcome)).toEqual({ status: "server_error", meter: false });
  });

  it("scrape_result is not metered: the scrape was counted when it started", async () => {
    scrapeResult.mockResolvedValue({ content: [{ type: "text", text: '{"status":"running"}' }] });
    const client = await connectedClient();
    await client.callTool({ name: "scrape_result", arguments: { handle: "11111111-2222-4333-8444-555555555555" } });
    expect(checkCallAllowance).not.toHaveBeenCalled();
    const event = trackToolCall.mock.calls[0]![1];
    expect(classifyOutcome(event.outcome).meter).toBe(false);
  });

  it("a user at the plan's allowance is stopped before a scrape starts", async () => {
    checkCallAllowance.mockResolvedValue({ allowed: false, message: "You have used this month's calls." });
    const client = await connectedClient();
    const result = await client.callTool({ name: "scrape_fetch", arguments: { url: PAGE } });
    expect(result.isError).toBe(true);
    expect(runScrapeTool).not.toHaveBeenCalled();
  });
});
