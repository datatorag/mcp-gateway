/**
 * A pooled client that the pool lets go of ends its session on the server.
 *
 * Real HTTP against a stand-in whose session handling mirrors the connector
 * plugins' (`test-utils/plugin-session-server.ts`). A pooled client lives
 * across calls, so its session is meant to stay; what is pinned is the two
 * moments the pool closes one: an idle client it evicts, and a server it
 * drops.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionPool } from "./pool";
import { startPluginSessionServer, type PluginSessionServer } from "../test-utils/plugin-session-server";

let plugin: PluginSessionServer;

beforeAll(async () => {
  plugin = await startPluginSessionServer();
});

afterAll(async () => {
  await plugin.close();
});

beforeEach(async () => {
  await plugin.reset();
});

const sessionsLeft = async (): Promise<number> => {
  await vi.waitFor(() => expect(plugin.sessions.size).toBe(0), { timeout: 1_500, interval: 5 }).catch(() => undefined);
  return plugin.sessions.size;
};

describe("the pool ends the session of a client it closes", () => {
  it("a client in use, and one released, keep their sessions", async () => {
    const pool = new ConnectionPool();
    try {
      const client = await pool.acquire("srv", plugin.url);
      expect((await client.listTools()).tools).toHaveLength(3);
      pool.release("srv", client);
      await new Promise((r) => setTimeout(r, 100));
      expect(plugin.sessions.size).toBe(1);
      expect(plugin.deletes).toHaveLength(0);
    } finally {
      await pool.drain();
      // The drain's own request, so it does not arrive during the next test.
      await sessionsLeft();
    }
  });

  it("idle clients it evicts", async () => {
    const pool = new ConnectionPool({ idleTimeoutMs: 40 });
    try {
      const first = await pool.acquire("srv", plugin.url);
      const second = await pool.acquire("srv", plugin.url);
      expect(plugin.sessions.size).toBe(2);
      pool.release("srv", first);
      pool.release("srv", second);
      expect(await sessionsLeft()).toBe(0);
      expect(plugin.deletes).toHaveLength(2);
    } finally {
      await pool.drain();
    }
  });

  it("every client of a pool that is drained", async () => {
    const pool = new ConnectionPool();
    const first = await pool.acquire("srv", plugin.url);
    const second = await pool.acquire("srv", plugin.url);
    pool.release("srv", first);
    pool.release("srv", second);
    expect(plugin.sessions.size).toBe(2);
    await pool.drain();
    expect(await sessionsLeft()).toBe(0);
    expect(plugin.deletes).toHaveLength(2);
  });
});
