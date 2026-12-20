/**
 * `connectInProcess`: the client the agent, the tool tester and the test
 * runner use to reach the gateway's own MCP server in this process.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { connectInProcess } from "./in-process-client";

afterEach(() => vi.restoreAllMocks());

describe("connectInProcess", () => {
  it("connects a client that the server knows by the name, version and capabilities it was given", async () => {
    const server = new Server({ name: "probe", version: "0.0.0" }, { capabilities: {} });
    const client = await connectInProcess(server, { name: "datatorag-test-runner", version: "0.1.0" }, {});
    expect(server.getClientVersion()).toEqual({ name: "datatorag-test-runner", version: "0.1.0" });
    expect(server.getClientCapabilities()).toEqual({});
    expect(client.getServerVersion()).toEqual({ name: "probe", version: "0.0.0" });
    await client.close();
  });

  it("closes both transports when a side fails to connect, and throws that failure", async () => {
    const close = vi.spyOn(InMemoryTransport.prototype, "close");
    const server = new Server({ name: "probe", version: "0.0.0" }, { capabilities: {} });
    vi.spyOn(server, "connect").mockRejectedValue(new Error("server would not start"));
    await expect(connectInProcess(server, { name: "c", version: "1.0.0" })).rejects.toThrow("server would not start");
    // Both ends of the pair were closed (closing one end also closes its
    // peer, so each can be closed more than once).
    expect(new Set(close.mock.contexts).size).toBe(2);
  });
});
