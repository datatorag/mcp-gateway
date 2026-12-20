/**
 * The timings a tools/list reports: the tool rows, the role read and
 * the whole handler, each a number, plus the pool; and a pool read that
 * throws fails nothing.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

vi.mock("./track", () => ({
  trackToolCall: vi.fn().mockResolvedValue(undefined),
  trackSkillSearched: vi.fn().mockResolvedValue(undefined),
  trackSkillApplied: vi.fn().mockResolvedValue(undefined),
  trackSkillEvent: vi.fn().mockResolvedValue(undefined),
}));
const trackMcpToolsListed = vi.fn().mockResolvedValue(undefined);
vi.mock("./mcp-analytics", () => ({
  trackMcpToolsListed: (...args: unknown[]) => trackMcpToolsListed(...args),
}));
vi.mock("./connected-accounts", () => ({ listConnectedAccounts: vi.fn().mockResolvedValue([]) }));
vi.mock("./connected-services", () => ({ listConnectedServiceIds: vi.fn().mockResolvedValue(new Set<string>()) }));
vi.mock("./user-tools", () => ({
  listUserToolRows: vi.fn().mockResolvedValue([]),
  buildPluginServerUrl: () => "http://127.0.0.1:40000/mcp",
  callPluginToolOnce: vi.fn(),
}));
vi.mock("./billing/enforce", () => ({ checkCallAllowance: vi.fn().mockResolvedValue({ allowed: true }) }));
const isAdmin = vi.fn().mockResolvedValue(false);
vi.mock("./admin", () => ({ isAdmin: (...a: unknown[]) => isAdmin(...a) }));

import { createMcpServer, visibleBuiltins, BUILT_IN_TOOLS } from "./mcp-server";
import type { ConnectionPool } from "./pool";
import { isRestricted } from "./access/visibility";

const poolMock = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;

async function listWith(db: Database) {
  const server = createMcpServer("u1", db, poolMock);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  await client.connect(c);
  return client.listTools();
}

beforeEach(() => {
  vi.clearAllMocks();
  isAdmin.mockResolvedValue(false);
});

describe("tools/list timings", () => {
  it("reports tools_rows_ms, admin_ms and total_ms as numbers, with the pool", async () => {
    const db = { $client: { options: { max: 10 } } } as unknown as Database;
    const out = await listWith(db);
    expect(Array.isArray(out.tools)).toBe(true);
    expect(trackMcpToolsListed).toHaveBeenCalledTimes(1);
    const timing = trackMcpToolsListed.mock.calls[0][2].timing as Record<string, unknown>;
    // The runner tools are restricted to staff, so every listing reads the role.
    expect(BUILT_IN_TOOLS.some((t) => isRestricted(t))).toBe(true);
    for (const k of ["tools_rows_ms", "admin_ms", "total_ms", "pool_size", "pool_idle", "pool_waiting"]) {
      expect(typeof timing[k], k).toBe("number");
    }
    expect(timing).not.toHaveProperty("bearer_ms");
    expect(timing).not.toHaveProperty("launch_ms");
  });

  it("a pool read that throws fails nothing: the list is served and the pool properties are absent", async () => {
    const db = Object.defineProperty({}, "$client", {
      get() {
        throw new Error("client gone");
      },
    }) as unknown as Database;
    const out = await listWith(db);
    expect(out.tools.length).toBeGreaterThan(0);
    const timing = trackMcpToolsListed.mock.calls[0][2].timing as Record<string, unknown>;
    expect(typeof timing.total_ms).toBe("number");
    for (const k of ["pool_size", "pool_idle", "pool_waiting"]) expect(timing).not.toHaveProperty(k);
  });
});

describe("visibleBuiltins with a timing sink", () => {
  it("records admin_ms only when the role was read", async () => {
    const plain = BUILT_IN_TOOLS.filter((t) => !isRestricted(t));
    const none: { adminMs?: number } = {};
    await visibleBuiltins({} as Database, "u1", plain, none);
    expect(none).not.toHaveProperty("adminMs");

    const read: { adminMs?: number } = {};
    await visibleBuiltins({} as Database, "u1", BUILT_IN_TOOLS, read);
    expect(typeof read.adminMs).toBe("number");
  });
});
