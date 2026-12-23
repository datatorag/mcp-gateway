/**
 * The skills' connected set reads the access view: a restricted service
 * (Slack here) counts as connected only for a user entitled to it, so
 * skills_search, skills_get, and prompts/get never tell a holder who is not
 * staff that a Slack skill is connected and runnable, since the run would
 * not be handed Slack's tools. Staff are told it is.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { GENERIC_ERROR_MESSAGE } from "../lib/errors";

vi.mock("./track", () => ({
  trackToolCall: vi.fn().mockResolvedValue(undefined),
  trackSkillSearched: vi.fn().mockResolvedValue(undefined),
  trackSkillApplied: vi.fn().mockResolvedValue(undefined),
  trackSkillEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./mcp-analytics", () => ({ trackMcpToolsListed: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./connected-accounts", () => ({
  listConnectedAccounts: vi.fn().mockResolvedValue([
    { id: "a1", connectorType: "slack", accountEmail: "me@example.com", label: null, isDefault: true, connectedAt: new Date(0) },
  ]),
}));
// The account a call runs as is the dispatch's pick, read from the database.
vi.mock("./service-token", async (orig) => ({
  ...(await orig<typeof import("./service-token")>()),
  defaultAccountOf: vi.fn(async () => ({ accountEmail: "me@example.com" })),
}));
vi.mock("./connected-services", () => ({ listConnectedServiceIds: vi.fn(async () => new Set(["slack"])) }));
vi.mock("./user-tools", () => ({
  listUserToolRows: vi.fn().mockResolvedValue([]),
  buildPluginServerUrl: () => "http://127.0.0.1:40000/mcp",
  callPluginToolOnce: vi.fn(),
}));
vi.mock("./billing/enforce", () => ({ checkCallAllowance: vi.fn().mockResolvedValue({ allowed: true }) }));
const isAdmin = vi.fn();
vi.mock("./admin", () => ({ isAdmin: (...args: unknown[]) => isAdmin(...args) }));
// One skill that needs Slack, served as the user's own.
vi.mock("@/lib/skills", async (orig) => {
  const real = await orig<typeof import("@/lib/skills")>();
  const skill = { ...real.readSkillFiles()[0], slug: "slack-digest", title: "Slack digest", tools: ["slack_channels_list"] };
  return {
    ...real,
    getAllSkills: async () => [skill],
    getSkillBySlug: async (slug: string) => (slug === skill.slug ? skill : null),
  };
});

import { createMcpServer } from "./mcp-server";
import type { ConnectionPool } from "./pool";

const dbMock = {} as unknown as Database;
const poolMock = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;

async function connectedClient() {
  const server = createMcpServer("user-1", dbMock, poolMock, { baseUrl: "https://example.com" });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  return client;
}

const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");

async function searched() {
  const result = await (await connectedClient()).callTool({ name: "skills_search", arguments: {} });
  return (JSON.parse(textOf(result)) as { skills: { slug: string; runnable: boolean; needs: { connected: boolean }[] }[] }).skills.find(
    (s) => s.slug === "slack-digest"
  )!;
}

beforeEach(() => {
  vi.clearAllMocks();
  isAdmin.mockResolvedValue(false);
});

describe("the skills' connected set and a restricted service", () => {
  it("skills_search: not connected and not runnable for a holder who is not staff", async () => {
    const skill = await searched();
    expect(skill.runnable).toBe(false);
    expect(skill.needs.every((n) => !n.connected)).toBe(true);
  });

  it("skills_search: connected and runnable for staff", async () => {
    isAdmin.mockResolvedValue(true);
    const skill = await searched();
    expect(skill.runnable).toBe(true);
  });

  it("skills_get and prompts/get tell a holder who is not staff that Slack is not connected, and staff that it is", async () => {
    const client = await connectedClient();
    const viaTool = textOf(await client.callTool({ name: "skills_get", arguments: { slug: "slack-digest" } }));
    const viaPrompt = (await client.getPrompt({ name: "slack-digest" })).messages[0].content;
    expect((viaPrompt as { text: string }).text).toBe(viaTool);
    expect(viaTool).toContain("This skill needs Slack, which is not connected.");
    // No account of the restricted service is named, under accounts or anywhere.
    expect(viaTool).not.toContain("me@example.com");

    isAdmin.mockResolvedValue(true);
    const staffText = textOf(await (await connectedClient()).callTool({ name: "skills_get", arguments: { slug: "slack-digest" } }));
    expect(staffText).toContain("Slack is connected.");
    expect(staffText).toContain("me@example.com");
  });

  it("skills_get and prompts/get fail, rather than leaving Slack out, when the role cannot be read", async () => {
    // Their text is what a run is started from: a role that cannot be read
    // must fail the call, not quietly drop a connected service or account.
    isAdmin.mockRejectedValue(new Error("role read failed"));
    const client = await connectedClient();
    const viaTool = await client.callTool({ name: "skills_get", arguments: { slug: "slack-digest" } });
    expect(viaTool.isError).toBe(true);
    expect(textOf(viaTool)).not.toContain("This skill needs");
    // prompts/get fails with code -32603 and exactly the generic sentence
    // (the client SDK adds its prefix once); the cause stays in the server
    // log, never on the wire.
    await expect(client.getPrompt({ name: "slack-digest" })).rejects.toMatchObject({
      code: -32603,
      message: `MCP error -32603: ${GENERIC_ERROR_MESSAGE}`,
    });
  });
});
