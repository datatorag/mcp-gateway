/**
 * SCRUM-518: every request to /mcp without a token, served openly or
 * refused, has to be followed per source through the OAuth steps after it.
 * The join is `peer_hash`, the salted hash of the request's peer that
 * `auth-failure-context.ts` computes, and every event in the funnel must
 * carry the same one: one helper, never a second hash. These walk one
 * source through the real handlers over HTTP and compare.
 */
import { createServer, type Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";

const capture = vi.fn();
vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => ({ capture }) }));

import { createOpenDiscovery, openDiscoveryRequest } from "../open-discovery";
import { mcpBearerGate, type McpAuthState } from "../bearer-auth";
import { authFailureContext, peerHash } from "../auth-failure-context";
import { extractClientInfo, trackMcpAuthFailed, trackMcpDiscovery } from "../mcp-analytics";
import { createRegisterRouter } from "./register";
import { metadataReadRecorder } from "./funnel-events";
import { createProtectedResourceRouter } from "./protected-resource";
import { MCP_SERVER_CAPABILITIES, MCP_SERVER_INFO } from "../mcp-server";

const SALT = "test-salt";
const db = { insert: () => ({ values: async () => undefined }) } as unknown as Database;
let server: Server;
let base: string;

beforeAll(async () => {
  const openDiscovery = createOpenDiscovery({
    baseUrl: "https://gateway.example",
    salt: SALT,
    serverSha: "sha-test",
    listTools: async () => [],
    listPrompts: async () => [],
    instructions: async () => "DataToRAG gives you tools.",
    serverInfo: MCP_SERVER_INFO,
    capabilities: MCP_SERVER_CAPABILITIES,
    track: (d) => void trackMcpDiscovery(db, d),
  });
  const app = express();
  app.use(metadataReadRecorder({ salt: SALT }));
  app.use(createProtectedResourceRouter("https://gateway.example"));
  app.use("/oauth", express.json());
  app.use(createRegisterRouter(db, { salt: SALT }));
  app.use("/mcp", mcpBearerGate(async () => ({ ok: false, reason: "invalid", userId: null }), {
    authed: express.json(),
    unauthed: express.json(),
  }));
  // The two answers mcp-endpoint.ts gives a request with no token, as it gives them.
  app.all("/mcp", async (req, res) => {
    const state = res.locals.mcpAuth as McpAuthState;
    const method = openDiscoveryRequest(req);
    if (state.header === "missing" && method) {
      await openDiscovery.handle(req, res, method);
      return;
    }
    const context = authFailureContext(req, state, extractClientInfo(req.body), SALT);
    void trackMcpAuthFailed(db, { userId: null, reason: "missing_credential", method: req.method, context });
    res.status(401).json({ error: "unauthorized" });
  });
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (typeof addr === "string" || addr === null) throw new Error("no port");
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => capture.mockClear());

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Claude\nCode", version: "2.1" } },
};

function headers(ip: string, ua = "claude-code/2.1") {
  return {
    "cf-connecting-ip": ip,
    "user-agent": ua,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
}

async function send(path: string, ip: string, init: { method?: string; body?: unknown; ua?: string } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: headers(ip, init.ua),
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  await res.text();
  return res;
}

async function eventNamed(name: string) {
  await vi.waitFor(() => expect(capture.mock.calls.some((c) => c[0].event === name)).toBe(true));
  return capture.mock.calls.map((c) => c[0]).find((c) => c.event === name);
}

describe("one source, one peer_hash, across the funnel (SCRUM-518)", () => {
  it("a discovery, then a metadata read and a registration from the same source, carry the same peer_hash", async () => {
    const ip = "203.0.113.61";
    expect((await send("/mcp", ip, { method: "POST", body: INITIALIZE })).status).toBe(200);
    const discovery = await eventNamed("mcp_discovery");

    await send("/.well-known/oauth-protected-resource", ip);
    const read = await eventNamed("mcp_metadata_read");

    // The registration is a different request from the same source, with a
    // user agent of its own: the peer hash still joins.
    const reg = await send("/oauth/register", ip, {
      method: "POST",
      body: { redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], client_name: "Claude" },
      ua: "node",
    });
    expect(reg.status).toBe(201);
    const registered = await eventNamed("mcp_client_registered");

    const expected = peerHash(ip, SALT);
    expect(expected).toMatch(/^[0-9a-f]{16}$/);
    expect(discovery.properties.peer_hash).toBe(expected);
    expect(read.properties.peer_hash).toBe(expected);
    expect(registered.properties.peer_hash).toBe(expected);
    for (const e of [discovery, read, registered]) expect(JSON.stringify(e)).not.toContain(ip);
  });

  it("a refused request and a refused registration from the same source carry it too; another source does not", async () => {
    const ip = "203.0.113.62";
    expect((await send("/mcp", ip, { method: "POST", body: { jsonrpc: "2.0", id: 2, method: "tools/call" } })).status).toBe(401);
    const refused = await eventNamed("mcp_auth_failed");
    await send("/oauth/register", ip, { method: "POST", body: { redirect_uris: ["myapp://cb"] } });
    const regRefused = await eventNamed("mcp_client_registration_refused");

    expect(refused.properties.peer_hash).toBe(peerHash(ip, SALT));
    expect(regRefused.properties.peer_hash).toBe(refused.properties.peer_hash);
    expect(peerHash("203.0.113.63", SALT)).not.toBe(refused.properties.peer_hash);
  });

  it("mcp_discovery carries method, http_method and the client's name, cut and name-shaped", async () => {
    await send("/mcp", "203.0.113.64", { method: "POST", body: INITIALIZE });
    const discovery = await eventNamed("mcp_discovery");
    expect(discovery.properties).toMatchObject({ method: "initialize", http_method: "POST", client_name: "Claude Code" });
  });

  it("mcp_auth_failed carries method, http_method and the client's name", async () => {
    // An initialize that is refused: a batch is never open discovery.
    await send("/mcp", "203.0.113.65", { method: "POST", body: [INITIALIZE] });
    const refused = await eventNamed("mcp_auth_failed");
    expect(refused.properties).toMatchObject({ method: "batch", http_method: "POST", client_name: "Claude Code" });

    capture.mockClear();
    await send("/mcp", "203.0.113.65", { method: "GET" });
    const get = await eventNamed("mcp_auth_failed");
    expect(get.properties).toMatchObject({ method: null, http_method: "GET", client_name: null });
  });
});
