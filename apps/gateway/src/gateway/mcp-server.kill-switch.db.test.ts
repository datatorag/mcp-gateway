/**
 * The registry's two switches stop a call, not only the listing (real
 * Postgres, real dispatch; only analytics and the plugin are stand-ins).
 *
 * A client keeps the tool names it was once served. A tool with
 * `enabled = false`, or on a server that is not active, answers such a call
 * as a name that does not exist, and the plugin is not reached. These are
 * conditions in SQL, so a stubbed database would show nothing.
 *
 * The plugin is a generic one (no connected service), so no token is
 * involved and a call that goes through reaches the pool.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { mcpServers, tools } from "@datatorag-mcp/db";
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

const { createMcpServer } = await import("./mcp-server");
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

  it("still passes on a tool that has no row at all", async () => {
    expect(await call("active-mcp__unregistered")).toMatchObject({ content: [{ text: "plugin answered" }] });
  });
});
