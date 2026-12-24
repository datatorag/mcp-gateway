/**
 * The real MCP endpoint on a real Express app, for a database-backed test.
 *
 * `startMcpApp` mounts `mountMcpEndpoint` with the arguments `server.ts`
 * gives it, on an app that listens on a free local port. `signIn` gives a
 * user a real bearer row. `mcpClient` is an MCP client for a path as that
 * user, and `mcpFetch` is one raw request, for the answers a client library
 * would hide (a status, a header, a body's exact text).
 *
 * Nothing here stands in for the endpoint: the bearer gate, the session map,
 * and the handler are the module's own.
 */
import express from "express";
import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { oauthAccessTokens, type Database } from "@datatorag-mcp/db";
import { hashToken } from "@datatorag-mcp/auth";
import { mountMcpEndpoint, type McpEndpointMount } from "../gateway/mcp-endpoint";
import type { McpSessions } from "../gateway/mcp-session";
import { ConnectionPool } from "../gateway/pool";

export type McpTestApp = {
  /** The session map the endpoint was given, as `server.ts` holds it. */
  sessions: McpSessions;
  /** The local URL of a path on the app. */
  url(path: string): string;
  close(): Promise<void>;
};

/** Starts an app with the endpoint mounted. `baseUrl` is the public origin
 * the endpoint names in its answers; `mounts` defaults to what `server.ts`
 * mounts. */
export async function startMcpApp(
  db: Database,
  opts: { baseUrl?: string; mounts?: readonly McpEndpointMount[] } = {}
): Promise<McpTestApp> {
  const sessions: McpSessions = new Map();
  const pool = new ConnectionPool();
  const app = express();
  for (const mount of opts.mounts ?? [{ path: "/mcp", space: null }]) {
    mountMcpEndpoint(
      app,
      {
        db,
        pool,
        sessions,
        baseUrl: opts.baseUrl ?? "https://gw.example.test",
        env: { LEADS_IP_SALT: "", GATEWAY_SHA: "" },
      },
      mount
    );
  }
  const server: HttpServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    sessions,
    url: (path) => `${origin}${path}`,
    close: async () => {
      // An open stream would hold the listener open; end every session first.
      await Promise.all([...sessions.values()].map((s) => s.transport.close().catch(() => undefined)));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.drain();
    },
  };
}

/** Signs a user in: one live access token row, as the token endpoint writes
 * it, and the bearer that matches it. The value is random per call. */
export async function signIn(
  db: Database,
  userId: string,
  opts: { clientId?: string; expiresAt?: Date; revokedAt?: Date } = {}
): Promise<string> {
  const bearer = randomBytes(32).toString("base64url");
  await db.insert(oauthAccessTokens).values({
    token: bearer,
    tokenHash: hashToken(bearer),
    clientId: opts.clientId ?? "acceptance-client",
    userId,
    expiresAt: opts.expiresAt ?? new Date(Date.now() + 60 * 60_000),
    revokedAt: opts.revokedAt ?? null,
  });
  return bearer;
}

/** An initialized MCP client for a path, as the holder of a bearer.
 * `messages` is every JSON-RPC message the server sent after the handshake,
 * as it arrived, for a comparison the client's own parsing would blur.
 *
 * After the handshake the client opens its stream with a GET it does not
 * wait for. This returns once that GET is answered, so the client has no
 * request on its way that the caller never saw: closing the client right
 * away would otherwise leave the server still handling one, and whatever
 * that request records would appear during a later test. */
export async function mcpClient(
  app: McpTestApp,
  path: string,
  bearer: string,
  name = "acceptance"
): Promise<{ client: Client; messages: JSONRPCMessage[] }> {
  let streamAnswered!: () => void;
  const stream = new Promise<void>((resolve) => {
    streamAnswered = resolve;
  });
  const transport = new StreamableHTTPClientTransport(new URL(app.url(path)), {
    requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
    fetch: (url, init) => {
      const answer = fetch(url, init);
      // Answered or failed: either way it is no longer on its way.
      if (init?.method === "GET") void answer.then(streamAnswered, streamAnswered);
      return answer;
    },
  });
  const client = new Client({ name, version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);
  const messages: JSONRPCMessage[] = [];
  const deliver = transport.onmessage;
  transport.onmessage = (message) => {
    messages.push(message);
    deliver?.(message);
  };
  await stream;
  return { client, messages };
}

const JSON_RPC_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

/** One request to a path, exactly as given: no bearer unless one is passed,
 * no session id unless one is passed. */
export function mcpFetch(
  app: McpTestApp,
  path: string,
  req: { method?: string; bearer?: string; sessionId?: string; body?: unknown } = {}
): Promise<Response> {
  return fetch(app.url(path), {
    method: req.method ?? "POST",
    headers: {
      ...JSON_RPC_HEADERS,
      ...(req.bearer ? { authorization: `Bearer ${req.bearer}` } : {}),
      ...(req.sessionId ? { "mcp-session-id": req.sessionId } : {}),
    },
    ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
  });
}

/** A JSON-RPC request, or a notification when `id` is null. */
export function rpc(method: string, id: number | null = 1, params: Record<string, unknown> = {}) {
  return id === null ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id, method, params };
}

/** The initialize request a client of the given name sends first. The name is
 * in the events the request leaves, so a test that sends its own name can
 * tell those events from every other request's. */
export function initializeAs(clientName: string) {
  return rpc("initialize", 1, {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: clientName, version: "1.2" },
  });
}

/** The initialize request a client sends first. */
export const INITIALIZE = initializeAs("probe");
