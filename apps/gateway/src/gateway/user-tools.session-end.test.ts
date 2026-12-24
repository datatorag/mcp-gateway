/**
 * A one-shot tool call ends its session on the server it called.
 *
 * Real HTTP against a stand-in whose session handling mirrors the connector
 * plugins' (`test-utils/plugin-session-server.ts`): the SDK's client and
 * server, nothing mocked. What is pinned: after a call, however it ended,
 * the server holds no session for it; and ending the session never changes
 * the call's answer, never delays it, and never outlives its limit.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { callMcpToolOnce, callPluginToolOnce } from "./user-tools";
import { SESSION_END_LIMIT_MS } from "./mcp-client-session";
import { startPluginSessionServer, type PluginSessionServer } from "../test-utils/plugin-session-server";
import { startFakeVendor } from "../test-utils/fake-vendor";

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

const call = (toolName: string, signal?: AbortSignal) =>
  callMcpToolOnce({
    url: plugin.url,
    headers: { "X-User-Token": "fixture-user-token" },
    toolName,
    args: {},
    clientName: "session-end-test",
    ...(signal ? { signal } : {}),
  });

/** The session is ended after the call has answered, so its end is waited
 * for. A session that is never ended fails here with the count left. */
const sessionsLeft = async (): Promise<number> => {
  await vi.waitFor(() => expect(plugin.sessions.size).toBe(0), { timeout: 1_500, interval: 5 }).catch(() => undefined);
  return plugin.sessions.size;
};

describe("after a one-shot call, the server holds no session for it", () => {
  it("a call that answers", async () => {
    const result = await call("echo");
    expect(result.content).toEqual([{ type: "text", text: "echoed" }]);
    expect(result.isError).toBeFalsy();
    expect(await sessionsLeft()).toBe(0);
  });

  it("a call whose tool answers with an error result", async () => {
    const result = await call("refuses");
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "refused" }]);
    expect(await sessionsLeft()).toBe(0);
  });

  it("a call that throws, and the error is the call's own", async () => {
    const thrown = await call("no_such_tool").catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(McpError);
    expect((thrown as McpError).message).toContain("Unknown tool: no_such_tool");
    expect(await sessionsLeft()).toBe(0);
  });

  it("a call aborted while its tool is still running", async () => {
    const controller = new AbortController();
    const pending = call("waits", controller.signal).catch((err: unknown) => err);
    await vi.waitFor(() => expect(plugin.waiting).toBe(1), { timeout: 2_000, interval: 5 });
    expect(plugin.sessions.size).toBe(1);
    controller.abort(new Error("the caller gave up"));
    const thrown = await pending;
    expect(String(thrown)).toContain("the caller gave up");
    expect(await sessionsLeft()).toBe(0);
  });

  it("a call aborted during connect, after the server named the session", async () => {
    // The answer to initialize stops after its headers, so the client knows
    // the session id and is still connecting when the caller gives up. The
    // SDK closes its transport itself on a failed connect, before the
    // gateway can end anything through it.
    plugin.stallNextInitialize = true;
    const controller = new AbortController();
    const pending = call("echo", controller.signal).catch((err: unknown) => err);
    await vi.waitFor(() => expect(plugin.sessions.size).toBe(1), { timeout: 2_000, interval: 5 });
    await new Promise((r) => setTimeout(r, 50));
    controller.abort(new Error("the caller gave up"));
    const thrown = await pending;
    expect(String(thrown)).toContain("the caller gave up");
    expect(await sessionsLeft()).toBe(0);
  });

  it("one hundred calls, one after another", async () => {
    for (let i = 0; i < 100; i++) await call("echo");
    expect(await sessionsLeft()).toBe(0);
    expect(plugin.deletes).toHaveLength(100);
  });

  it("a plugin call, and the request that ends it carries the session id and the same headers as the call", async () => {
    const result = await callPluginToolOnce({
      serverUrl: plugin.url,
      userToken: "fixture-user-token",
      toolName: "echo",
      args: {},
      clientName: "session-end-test",
      contextHeaders: { "X-Fixture-Context": "42" },
    });
    expect(result.content).toEqual([{ type: "text", text: "echoed" }]);
    expect(await sessionsLeft()).toBe(0);
    expect(plugin.deletes).toHaveLength(1);
    expect(plugin.deletes[0].headers).toMatchObject({ "x-user-token": "fixture-user-token", "x-fixture-context": "42" });
    expect(plugin.deletes[0].headers["mcp-session-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(plugin.deletes[0].headers["mcp-protocol-version"]).toBeTruthy();
  });
});

describe("ending the session never costs the call anything", () => {
  it("a server that never answers the DELETE: the call answers at once, and the request is dropped at the limit", async () => {
    plugin.onDelete = "hang";
    const started = Date.now();
    const result = await call("echo");
    const took = Date.now() - started;
    expect(result.content).toEqual([{ type: "text", text: "echoed" }]);
    expect(took).toBeLessThan(SESSION_END_LIMIT_MS / 2);

    // The gateway lets go of the unanswered request at the limit, not
    // before and not long after: nothing of the call is left open.
    await vi.waitFor(() => expect(plugin.deletes[0]?.settledAfterMs).toEqual(expect.any(Number)), {
      timeout: SESSION_END_LIMIT_MS + 2_000,
      interval: 20,
    });
    const heldFor = plugin.deletes[0].settledAfterMs as number;
    expect(heldFor).toBeGreaterThanOrEqual(SESSION_END_LIMIT_MS - 100);
    expect(heldFor).toBeLessThan(SESSION_END_LIMIT_MS + 1_000);
    expect(plugin.deletes).toHaveLength(1);
  });

  it("a server that answers 405 to the DELETE: the call's answer is unchanged", async () => {
    plugin.onDelete = "405";
    const result = await call("echo");
    expect(result.content).toEqual([{ type: "text", text: "echoed" }]);
    await vi.waitFor(() => expect(plugin.deletes[0]?.settledAfterMs).toEqual(expect.any(Number)), { timeout: 2_000, interval: 5 });
    expect(plugin.deletes).toHaveLength(1);
    // The server kept the session, and that is the server's choice.
    expect(plugin.sessions.size).toBe(1);
  });

  it("a server that refuses the DELETE and a call that throws: the error is still the call's own", async () => {
    plugin.onDelete = "405";
    const thrown = await call("no_such_tool").catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(McpError);
    expect((thrown as McpError).message).toContain("Unknown tool: no_such_tool");
    await vi.waitFor(() => expect(plugin.deletes[0]?.settledAfterMs).toEqual(expect.any(Number)), { timeout: 2_000, interval: 5 });
  });

  it("a server that keeps no sessions is sent nothing", async () => {
    let deletes = 0;
    const vendor = await startFakeVendor(
      (mcp) => {
        mcp.tool("echo", {}, async () => ({ content: [{ type: "text", text: "echoed" }] }));
      },
      (app) => {
        app.delete("/mcp", (_req, res) => {
          deletes++;
          res.status(405).end();
        });
      }
    );
    try {
      const result = await callMcpToolOnce({ url: `${vendor.base}/mcp`, headers: {}, toolName: "echo", args: {}, clientName: "session-end-test" });
      expect(result.content).toEqual([{ type: "text", text: "echoed" }]);
      // A request to end a session is started before the call's promise
      // settles, so one that was sent has arrived well within this wait.
      await new Promise((r) => setTimeout(r, 150));
      expect(deletes).toBe(0);
    } finally {
      await vendor.close();
    }
  });
});
