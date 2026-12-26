/**
 * The registry's two switches stop a call, not only the listing (real
 * Postgres, real dispatch; only analytics, tokens and the plugin are
 * stand-ins). They hold on every way to a plugin: the dispatch, the read of a
 * referenced file, and the agent's own reads for its suggestions.
 *
 * A client keeps the tool names it was once served. A tool with
 * `enabled = false`, or on a server that is not active, answers such a call
 * as a name that does not exist, and the plugin is not reached. At the
 * dispatch a name with no row at all is answered the same way: a plugin tool
 * is called only while the registry holds its row. These are conditions in
 * SQL, so a stubbed database would show nothing.
 *
 * The dispatch's plugin is a generic one (no connected service), so no token
 * is involved and a call that goes through reaches the pool.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { mcpServers, tools } from "@datatorag-mcp/db";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../test-utils/db";

const trackToolCall = vi.fn().mockResolvedValue(undefined);
vi.mock("./track", async (orig) => ({
  ...(await orig<typeof import("./track")>()),
  trackToolCall: (...a: unknown[]) => trackToolCall(...a),
}));
vi.mock("../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../lib/brevo", () => ({ isInternalEmail: () => false }));

vi.mock("./service-token", async (orig) => ({
  ...(await orig<typeof import("./service-token")>()),
  getServiceToken: async () => "token-fixture",
  resolveServiceToken: async () => ({ token: "token-fixture", accountEmail: "a@example.com", scopes: null }),
}));
const pluginRead = vi.fn();
vi.mock("./user-tools", async (orig) => ({
  ...(await orig<typeof import("./user-tools")>()),
  callPluginToolOnce: (...a: unknown[]) => pluginRead(...a),
}));

const { createMcpServer } = await import("./mcp-server");
const { crossFile, FILE_REFERENCE_TYPES, sourceReadTool } = await import("./file-crossing");
const { sourceResolversFor } = await import("./file-source");
const { executeUserTool } = await import("./playground/tools");
type ConnectionPool = import("./pool").ConnectionPool;

const pluginCall = vi.fn();
const poolMock = {
  acquire: vi.fn(async () => ({ callTool: pluginCall })),
  release: vi.fn(),
} as unknown as ConnectionPool;

const STATUSES = ["active", "disabled", "error", "building", "pending"] as const;

describe.skipIf(!isDockerAvailable())("the registry's switches (real Postgres)", () => {
  let db: Database;
  let userId: string;

  beforeAll(async () => {
    db = await getTestDb();
    userId = await insertTestUser(db);
    const servers = await db
      .insert(mcpServers)
      .values(
        STATUSES.map((status, i) => ({ slug: `${status}-mcp`, name: status, containerPort: 40900 + i, status }))
      )
      .returning({ id: mcpServers.id, slug: mcpServers.slug });
    await db.insert(tools).values(
      servers.flatMap(({ id, slug }) => [
        { mcpServerId: id, name: "on", namespacedName: `${slug}__on`, enabled: true },
        { mcpServerId: id, name: "off", namespacedName: `${slug}__off`, enabled: false },
      ])
    );
  }, 120_000);
  afterAll(async () => {
    await stopTestDb();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    pluginCall.mockResolvedValue({ content: [{ type: "text", text: "plugin answered" }] });
  });

  async function call(name: string) {
    const server = createMcpServer(userId, db, poolMock, { baseUrl: "https://gw.example.test" });
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    const result = await client.callTool({ name, arguments: {} });
    await client.close();
    return result;
  }

  it("runs an enabled tool on an active server", async () => {
    expect(await call("active-mcp__on")).toMatchObject({ content: [{ text: "plugin answered" }] });
    expect(pluginCall).toHaveBeenCalledTimes(1);
  });

  it("answers a disabled tool as an unknown one, and reaches nothing", async () => {
    expect(await call("active-mcp__off")).toEqual({
      content: [{ type: "text", text: 'Unknown tool: "active-mcp__off"' }],
      isError: true,
    });
    expect(pluginCall).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
  });

  it.each(STATUSES.filter((s) => s !== "active"))("answers a %s server as an unknown one", async (status) => {
    expect(await call(`${status}-mcp__on`)).toEqual({
      content: [{ type: "text", text: `Unknown server: "${status}-mcp"` }],
      isError: true,
    });
    expect(pluginCall).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
  });

  it("answers a tool that has no row at all as an unknown one, and reaches nothing", async () => {
    expect(await call("active-mcp__unregistered")).toEqual({
      content: [{ type: "text", text: 'Unknown tool: "active-mcp__unregistered"' }],
      isError: true,
    });
    expect(poolMock.acquire).not.toHaveBeenCalled();
    expect(pluginCall).not.toHaveBeenCalled();
    expect(trackToolCall).not.toHaveBeenCalled();
  });

  describe("on a connector's plugin", () => {
    const FILE_TOOL = sourceReadTool("gmail_attachment");
    const LIST_TOOL = "gws-mcp__gmail_list";

    beforeAll(async () => {
      const [server] = await db
        .insert(mcpServers)
        .values({ slug: "gws-mcp", name: "Google", containerPort: 40950, status: "active" })
        .returning({ id: mcpServers.id });
      await db.insert(tools).values(
        [FILE_TOOL, LIST_TOOL].map((name) => ({
          mcpServerId: server.id,
          name: name.split("__")[1],
          namespacedName: name,
        }))
      );
    });
    beforeEach(async () => {
      pluginRead.mockResolvedValue({ content: [{ type: "text", text: "plugin read" }] });
      await db.update(mcpServers).set({ status: "active" }).where(eq(mcpServers.slug, "gws-mcp"));
      await db.update(tools).set({ enabled: true });
    });

    const serverStatus = (status: (typeof STATUSES)[number]) =>
      db.update(mcpServers).set({ status }).where(eq(mcpServers.slug, "gws-mcp"));
    const switchOff = (name: string) =>
      db.update(tools).set({ enabled: false }).where(eq(tools.namespacedName, name));

    describe("a referenced file", () => {
      const fetchFn = vi.fn(async (url: string | URL) =>
        String(url).endsWith("/internal/file-bytes")
          ? new Response("file bytes", {
              headers: { "Content-Type": "text/plain", "X-File-Name": encodeURIComponent("a.txt") },
            })
          : Response.json({ content: [{ type: "text", text: "attached" }], isError: false })
      );
      const cross = (file: Record<string, unknown>) =>
        crossFile({
          userId,
          tool: "atlassian-mcp__jira_add_attachment",
          toolName: "jira_add_attachment",
          args: { issue_key: "FIX-1", file },
          destinationUrl: "http://localhost:40002/mcp",
          destinationToken: "destination-token-fixture",
          ...sourceResolversFor(db, userId),
          surface: "mcp",
          connectionsUrl: "https://gw.example.test/dashboard/connections",
          fetchFn: fetchFn as unknown as typeof fetch,
        });
      const ATTACHMENT = { type: "gmail_attachment", message_id: "m1", part_id: "1" };
      // True, and not "not connected": the account is, and connecting it
      // again would change nothing.
      const NOT_AVAILABLE =
        "A gmail_attachment file cannot be read right now: the connector that holds it is not available.";

      it("is read while its tool and its server are on", async () => {
        expect((await cross(ATTACHMENT)).isError).toBe(false);
        expect(fetchFn).toHaveBeenCalledTimes(2);
      });

      it("is not read when its read tool is switched off", async () => {
        await switchOff(FILE_TOOL);
        const result = await cross(ATTACHMENT);
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain(NOT_AVAILABLE);
        expect(fetchFn).not.toHaveBeenCalled();
      });

      it("is not read as a whole message either, which carries its attachments", async () => {
        const message = { type: "gmail_message", message_id: "m1" };
        expect((await cross(message)).isError).toBe(false);
        fetchFn.mockClear();
        await switchOff(FILE_TOOL);
        const result = await cross(message);
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain("the connector that holds it is not available");
        expect(fetchFn).not.toHaveBeenCalled();
      });

      it("is still read when only another tool is switched off", async () => {
        await switchOff(LIST_TOOL);
        expect((await cross(ATTACHMENT)).isError).toBe(false);
      });

      it.each(STATUSES.filter((s) => s !== "active"))("is not read on a %s server", async (status) => {
        await serverStatus(status);
        const result = await cross(ATTACHMENT);
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain(NOT_AVAILABLE);
        expect(fetchFn).not.toHaveBeenCalled();
      });

      it("is still read through a tool that has no row, for every reference type", async () => {
        const { resolvePluginUrl } = sourceResolversFor(db, userId);
        for (const [type, { plugin }] of Object.entries(FILE_REFERENCE_TYPES)) {
          expect(await resolvePluginUrl(plugin, sourceReadTool(type)), type).toMatch(/^http/);
        }
      });
    });

    describe("the agent's own read", () => {
      const read = () => executeUserTool(db, userId, LIST_TOOL, {});

      it("runs while its tool and its server are on", async () => {
        expect(await read()).toEqual({ text: "plugin read", isError: false });
      });

      it("is refused when its tool is switched off", async () => {
        await switchOff(LIST_TOOL);
        await expect(read()).rejects.toMatchObject({ status: 400, message: `Unknown tool: ${LIST_TOOL}` });
        expect(pluginRead).not.toHaveBeenCalled();
      });

      it.each(STATUSES.filter((s) => s !== "active"))("is refused on a %s server", async (status) => {
        await serverStatus(status);
        await expect(read()).rejects.toMatchObject({ status: 400, message: "Unknown server: gws-mcp" });
        expect(pluginRead).not.toHaveBeenCalled();
      });
    });
  });
});
