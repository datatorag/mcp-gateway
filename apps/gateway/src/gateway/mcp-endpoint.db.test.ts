/**
 * The MCP endpoint module, over real HTTP, against a real Postgres.
 *
 * Every status, header, and body below was read off the gateway while the
 * endpoint was still written inside `server.ts`, with the public origin set
 * to the one this file uses. They are the answers a client depends on: the
 * 401 and its challenge start OAuth, the 404 for a session id this process
 * does not hold makes a client start a new session without asking the user,
 * and a session id is worth nothing with another user's bearer.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../test-utils/db";
import {
  INITIALIZE,
  initializeAs,
  mcpClient,
  mcpFetch,
  rpc,
  signIn,
  startMcpApp,
  type McpTestApp,
} from "../test-utils/mcp-app";

/** Every analytics event the process captured, in order. */
const events = vi.hoisted(() => [] as { distinctId: string; event: string; properties: Record<string, unknown> }[]);
vi.mock("../lib/posthog-server", () => ({
  getPosthog: () => ({ capture: (e: (typeof events)[number]) => void events.push(e), identify: vi.fn() }),
  shutdownPosthog: vi.fn(),
}));
vi.mock("../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));

const { closeSessionsForUser } = await import("./mcp-session");

const BASE = "https://gw.example.test";
const METADATA = `${BASE}/.well-known/oauth-protected-resource`;
const MESSAGE = `Sign in at ${BASE}/auth/google. Setup guide: ${BASE}/docs/getting-started.`;
const STALE_SESSION = "22222222-2222-4222-8222-222222222222";

describe.skipIf(!isDockerAvailable())("the MCP endpoint at /mcp", () => {
  let db: Database;
  let app: McpTestApp;
  let userA: string;
  let userB: string;
  let bearerA: string;
  let bearerB: string;

  beforeAll(async () => {
    db = await getTestDb();
    app = await startMcpApp(db, { baseUrl: BASE });
    userA = await insertTestUser(db);
    userB = await insertTestUser(db);
    bearerA = await signIn(db, userA);
    bearerB = await signIn(db, userB);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await stopTestDb();
  });

  /** Starts a session over raw HTTP and returns its id. */
  async function initialize(bearer: string): Promise<string> {
    const res = await mcpFetch(app, "/mcp", { bearer, body: INITIALIZE });
    expect(res.status).toBe(200);
    await res.text();
    const id = res.headers.get("mcp-session-id");
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    return id!;
  }

  describe("without a bearer", () => {
    it.each(["POST", "GET", "DELETE"])("%s is a 401 with the challenge and the body", async (method) => {
      const res = await mcpFetch(app, "/mcp", {
        method,
        ...(method === "POST" ? { body: rpc("tools/call", 1, { name: "echo", arguments: { message: "x" } }) } : {}),
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${METADATA}"`);
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(await res.text()).toBe(
        JSON.stringify({ error: "unauthorized", resource_metadata: METADATA, message: MESSAGE })
      );
    });

    it("a session id changes nothing: no session is looked up for a caller with no bearer", async () => {
      const session = await initialize(bearerA);
      const res = await mcpFetch(app, "/mcp", {
        sessionId: session,
        body: rpc("tools/call", 1, { name: "echo", arguments: { message: "x" } }),
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${METADATA}"`);
    });

    it("one discovery message is answered with no session and no challenge", async () => {
      const before = app.sessions.size;
      const res = await mcpFetch(app, "/mcp", { body: INITIALIZE });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(res.headers.get("mcp-session-id")).toBeNull();
      expect(res.headers.get("www-authenticate")).toBeNull();
      const body = (await res.json()) as { result: { serverInfo: unknown; capabilities: unknown } };
      expect(body.result.serverInfo).toEqual({ name: "datatorag-mcp", version: "0.1.0" });
      expect(body.result.capabilities).toEqual({ tools: { listChanged: true }, prompts: {} });
      expect(app.sessions.size).toBe(before);
    });
  });

  describe("with a bearer that fails", () => {
    it("an unknown, an expired, and a revoked token get the same 401 invalid_token", async () => {
      const expired = await signIn(db, userA, { expiresAt: new Date(Date.now() - 60_000) });
      const revoked = await signIn(db, userA, { revokedAt: new Date(Date.now() - 60_000) });
      const unknown = ["not", "a", "token", "anyone", "holds"].join("-");
      for (const bearer of [unknown, expired, revoked]) {
        const res = await mcpFetch(app, "/mcp", { bearer, body: INITIALIZE });
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe(
          `Bearer error="invalid_token", error_description="The access token is invalid or expired", resource_metadata="${METADATA}"`
        );
        expect(await res.text()).toBe(
          JSON.stringify({ error: "invalid_token", resource_metadata: METADATA, message: MESSAGE })
        );
      }
    });

    it("a dashboard session token is not a bearer", async () => {
      const web = await signIn(db, userA, { clientId: "web" });
      const res = await mcpFetch(app, "/mcp", { bearer: web, body: INITIALIZE });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain(`error="invalid_token"`);
    });

    it("is never discovery, and is refused before any session is looked up", async () => {
      const session = await initialize(bearerA);
      const expired = await signIn(db, userA, { expiresAt: new Date(Date.now() - 60_000) });
      const res = await mcpFetch(app, "/mcp", { bearer: expired, sessionId: session, body: rpc("tools/list", 2) });
      expect(res.status).toBe(401);
    });
  });

  describe("a session id this process does not hold", () => {
    it.each(["POST", "GET", "DELETE"])("%s is a 404 session_not_found", async (method) => {
      const res = await mcpFetch(app, "/mcp", {
        method,
        bearer: bearerA,
        sessionId: STALE_SESSION,
        ...(method === "POST" ? { body: rpc("tools/list", 9) } : {}),
      });
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(res.headers.get("www-authenticate")).toBeNull();
      expect(await res.text()).toBe('{"error":"session_not_found"}');
    });

    it("a client that gets the 404 starts a new session on the same bearer", async () => {
      const first = await initialize(bearerA);
      // What a restart does to the map: the id is gone, the bearer is not.
      await app.sessions.get(first)!.transport.close();
      expect(app.sessions.has(first)).toBe(false);
      const stale = await mcpFetch(app, "/mcp", { bearer: bearerA, sessionId: first, body: rpc("tools/list", 2) });
      expect(stale.status).toBe(404);
      const second = await initialize(bearerA);
      expect(second).not.toBe(first);
    });
  });

  describe("a session id used with another user's bearer", () => {
    it.each(["POST", "GET", "DELETE"])("%s is the same 404, and the session is untouched", async (method) => {
      const session = await initialize(bearerA);
      const res = await mcpFetch(app, "/mcp", {
        method,
        bearer: bearerB,
        sessionId: session,
        ...(method === "POST" ? { body: rpc("tools/list", 10) } : {}),
      });
      expect(res.status).toBe(404);
      expect(await res.text()).toBe('{"error":"session_not_found"}');
      // The owner's session was neither routed into nor ended.
      expect(app.sessions.get(session)?.userId).toBe(userA);
      const own = await mcpFetch(app, "/mcp", { bearer: bearerA, sessionId: session, body: rpc("tools/list", 11) });
      expect(own.status).toBe(200);
      expect(await own.text()).toContain('"tools":[');
    });
  });

  describe("a signed-in caller", () => {
    it("initialize answers on a stream, names the session, and holds one entry for it", async () => {
      const res = await mcpFetch(app, "/mcp", { bearer: bearerA, body: INITIALIZE });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/event-stream");
      expect(res.headers.get("cache-control")).toBe("no-cache");
      const id = res.headers.get("mcp-session-id")!;
      const text = await res.text();
      expect(text.startsWith('event: message\ndata: {"result":{"protocolVersion":"2025-06-18",')).toBe(true);
      expect(text).toContain('"serverInfo":{"name":"datatorag-mcp","version":"0.1.0"}');
      const entry = app.sessions.get(id)!;
      expect(entry.userId).toBe(userA);
      // Every session is in the personal space.
      expect(entry.organizationId).toBeNull();
    });

    it("a notification is a 202, a tool call a stream, and DELETE ends the session", async () => {
      const session = await initialize(bearerA);
      const note = await mcpFetch(app, "/mcp", { bearer: bearerA, sessionId: session, body: rpc("notifications/initialized", null) });
      expect(note.status).toBe(202);
      expect(await note.text()).toBe("");

      const call = await mcpFetch(app, "/mcp", {
        bearer: bearerA,
        sessionId: session,
        body: rpc("tools/call", 4, { name: "echo", arguments: { message: "capture-ping" } }),
      });
      expect(call.status).toBe(200);
      expect(call.headers.get("mcp-session-id")).toBe(session);
      expect(await call.text()).toBe(
        'event: message\ndata: {"result":{"content":[{"type":"text","text":"[datatorag-mcp echo] capture-ping"}]},"jsonrpc":"2.0","id":4}\n\n'
      );

      const end = await mcpFetch(app, "/mcp", { method: "DELETE", bearer: bearerA, sessionId: session });
      expect(end.status).toBe(200);
      expect(await end.text()).toBe("");
      expect(app.sessions.has(session)).toBe(false);
      const after = await mcpFetch(app, "/mcp", { bearer: bearerA, sessionId: session, body: rpc("tools/list", 14) });
      expect(after.status).toBe(404);
    });

    it("GET on a session opens its stream", async () => {
      const session = await initialize(bearerA);
      const ctl = new AbortController();
      const res = await fetch(app.url("/mcp"), {
        headers: { accept: "text/event-stream", authorization: `Bearer ${bearerA}`, "mcp-session-id": session },
        signal: ctl.signal,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/event-stream");
      expect(res.headers.get("mcp-session-id")).toBe(session);
      ctl.abort();
    });

    it.each(["GET", "DELETE"])("%s with no session id is a 400", async (method) => {
      const res = await mcpFetch(app, "/mcp", { method, bearer: bearerA });
      expect(res.status).toBe(400);
      expect(await res.text()).toBe('{"error":"Invalid or missing session"}');
    });

    it("a body over the default limit is taken, because the bearer was checked first", async () => {
      const session = await initialize(bearerA);
      const big = "y".repeat(150_000);
      const res = await mcpFetch(app, "/mcp", {
        bearer: bearerA,
        sessionId: session,
        body: rpc("tools/call", 7, { name: "echo", arguments: { message: big } }),
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(big);
      const unsigned = await mcpFetch(app, "/mcp", { body: rpc("tools/list", 2, { pad: big }) });
      expect(unsigned.status).toBe(413);
    });
  });

  describe("who the session's server is built for", () => {
    it("a link it makes is on the gateway's public origin", async () => {
      const { client } = await mcpClient(app, "/mcp", bearerA);
      try {
        const result = (await client.callTool({ name: "connect", arguments: {} })) as { content: { text: string }[] };
        expect(result.content[0].text).toContain(`${BASE}/connect/`);
      } finally {
        await client.close();
      }
    });
  });

  describe("closing a user's sessions", () => {
    it("closes every session of that user in the one map, and no other user's", async () => {
      await closeSessionsForUser(app.sessions, userA);
      await closeSessionsForUser(app.sessions, userB);
      const a1 = await initialize(bearerA);
      const a2 = await initialize(bearerA);
      const b = await initialize(bearerB);
      expect(await closeSessionsForUser(app.sessions, userA)).toBe(2);
      expect([...app.sessions.keys()]).toEqual([b]);
      for (const id of [a1, a2]) {
        const res = await mcpFetch(app, "/mcp", { bearer: bearerA, sessionId: id, body: rpc("tools/list", 2) });
        expect(res.status).toBe(404);
      }
      const still = await mcpFetch(app, "/mcp", { bearer: bearerB, sessionId: b, body: rpc("tools/list", 2) });
      expect(still.status).toBe(200);
      await still.text();
    });
  });

  describe("what a request leaves in the log", () => {
    it("a refusal is one line with no token in it, and a session start is one line naming the client", async () => {
      const lines: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
      try {
        await (await mcpFetch(app, "/mcp", { method: "GET" })).text();
        const { client } = await mcpClient(app, "/mcp", bearerA, "log-probe");
        await client.close();
      } finally {
        spy.mockRestore();
      }
      const refused = lines.find((l) => l.startsWith("[mcp-auth] refused "))!;
      expect(JSON.parse(refused.slice("[mcp-auth] refused ".length))).toMatchObject({
        reason: "missing_credential",
        http_method: "GET",
        path: "/mcp",
        reason_detail: "no_header",
        bearer_present: false,
      });
      const started = lines.find((l) => l.startsWith("[mcp] session started "))!;
      expect(JSON.parse(started.slice("[mcp] session started ".length))).toEqual({
        client_name: "log-probe",
        client_version: "1.0.0",
        protocol_version: expect.any(String),
        elicitation_form: false,
        elicitation_url: false,
      });
      expect(lines.join("\n")).not.toContain(bearerA);
    });
  });

  describe("what a request leaves as events", () => {
    type Captured = (typeof events)[number];
    type Where = Record<string, unknown>;

    /**
     * The events of one test. A capture is not awaited by the handler, so an
     * event can land after its request is answered, during whichever test is
     * running by then. The list is therefore never emptied, and a test counts
     * only the events `own` picks out, by something its own requests carry.
     */
    const eventsOf = (own: (e: Captured, at: number) => boolean) => {
      const named = (event: string, where: Where = {}) =>
        events.filter(
          (e, at) => e.event === event && own(e, at) && Object.entries(where).every(([k, v]) => e.properties[k] === v)
        );
      /** Waits for exactly one to land, and returns as soon as it has. The
       * timeout is long for a busy machine; it is never what passes a test. */
      const one = (event: string, where: Where = {}) =>
        vi.waitFor(
          () => {
            const found = named(event, where);
            expect(found, `${event} ${JSON.stringify(where)}`).toHaveLength(1);
            return found[0];
          },
          { timeout: 10_000, interval: 10 }
        );
      return { named, one };
    };

    /** A user only the calling test signs in: every event under the id is
     * that test's own. */
    const newCaller = async (token: { clientId?: string } = {}) => {
      const user = await insertTestUser(db);
      const bearer = await signIn(db, user, token);
      return { user, bearer, ...eventsOf((e) => e.distinctId === user) };
    };

    it("a refused request: received and refused, under no user", async () => {
      // This request has no user and names no client, so nothing in its
      // events is its own. They are the ones under no user from here on: such
      // an event is captured before its request is answered, and every such
      // request in this file waits for its answer, so no earlier one is
      // still to come.
      const from = events.length;
      const { one } = eventsOf((e, at) => at >= from && e.distinctId === "mcp_anonymous");
      await (await mcpFetch(app, "/mcp", { method: "DELETE" })).text();
      const received = await one("mcp_request_received");
      expect(received.distinctId).toBe("mcp_anonymous");
      expect(received.properties).toMatchObject({
        action: "bad_request",
        http_method: "DELETE",
        authenticated: false,
        open_discovery: false,
        total_ms: expect.any(Number),
      });
      expect(received.properties).not.toHaveProperty("bearer_ms");
      const refused = await one("mcp_auth_failed");
      expect(refused.properties).toMatchObject({ reason: "missing_credential", http_method: "DELETE", path: "/mcp" });
    });

    it("a discovery request: received as discovery, and its own event", async () => {
      // No user here either, but the request names its client, and each of
      // its events repeats the name.
      const clientName = "discovery-event-probe";
      const { named, one } = eventsOf((e) => e.properties.client_name === clientName);
      await (await mcpFetch(app, "/mcp", { body: initializeAs(clientName) })).text();
      const received = await one("mcp_request_received");
      expect(received.properties).toMatchObject({ action: "initialize", authenticated: false, open_discovery: true });
      const discovery = await one("mcp_discovery");
      expect(discovery.properties).toMatchObject({ method: "initialize", outcome: "served", client_name: clientName });
      expect(named("mcp_auth_failed")).toHaveLength(0);
    });

    it("a session: each request, the handshake, the listing, and the call, under the user and the token's client", async () => {
      const { user, bearer, named, one } = await newCaller({ clientId: "client-under-test" });
      const { client } = await mcpClient(app, "/mcp", bearer, "event-probe");
      try {
        const received = await one("mcp_request_received", { action: "initialize" });
        expect(received.distinctId).toBe(user);
        expect(received.properties).toMatchObject({
          http_method: "POST",
          authenticated: true,
          client_name: "event-probe",
          client_version: "1.0.0",
          bearer_ms: expect.any(Number),
          launch_ms: expect.any(Number),
          total_ms: expect.any(Number),
          stale_session: false,
          // The pool as the gate found it.
          pool_size: expect.any(Number),
        });
        const started = await one("mcp_session_initialized");
        expect(started.distinctId).toBe(user);
        expect(started.properties).toMatchObject({
          client_name: "event-probe",
          client_version: "1.0.0",
          elicitation_form: false,
          elicitation_url: false,
          auth_kind: "oauth",
          transport: "streamable_http",
          // The same numbers as the request's own event.
          bearer_ms: received.properties.bearer_ms,
          launch_ms: received.properties.launch_ms,
          total_ms: received.properties.total_ms,
        });

        await client.listTools();
        const listed = await one("mcp_tools_listed");
        expect(listed.properties).toMatchObject({
          client_name: "event-probe",
          // What the client asked for at initialize, read off that request.
          protocol_version: LATEST_PROTOCOL_VERSION,
        });

        await client.callTool({ name: "echo", arguments: { message: "hi" } });
        const call = await one("tool_call");
        expect(call.distinctId).toBe(user);
        expect(call.properties).toMatchObject({
          tool_name: "echo",
          status: "success",
          metered: false,
          surface: "mcp",
          client_id: "client-under-test",
          client_name: "event-probe",
        });
        expect(named("mcp_request_received", { action: "route" }).length).toBeGreaterThan(0);
      } finally {
        await client.close();
      }
    });

    it("a session id nobody holds: received once, as an unknown session and a stale one", async () => {
      // The one request this caller ever makes, so the one event under them.
      const { user, bearer, one } = await newCaller();
      await (await mcpFetch(app, "/mcp", { bearer, sessionId: STALE_SESSION, body: rpc("tools/list", 2) })).text();
      const stale = await one("mcp_request_received");
      expect(stale.distinctId).toBe(user);
      expect(stale.properties).toMatchObject({ action: "unknown_session", authenticated: true, stale_session: true });
    });
  });

  describe("on another path", () => {
    let elsewhere: McpTestApp;

    beforeAll(async () => {
      elsewhere = await startMcpApp(db, { baseUrl: BASE, mounts: [{ path: "/elsewhere", space: null }] });
    });

    afterAll(async () => {
      await elsewhere?.close();
    });

    it("answers on the path it is given, and registers nothing at any other", async () => {
      const there = await mcpFetch(elsewhere, "/elsewhere", { method: "GET" });
      expect(there.status).toBe(401);
      expect(there.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${METADATA}"`);
      // With nothing else on the app, a path the endpoint did not register gets
      // the framework's own answer for a route that does not exist.
      for (const path of ["/mcp", "/elsewhere/more", "/"]) {
        const res = await mcpFetch(elsewhere, path, { method: "GET" });
        expect(res.status).toBe(404);
        expect(res.headers.get("www-authenticate")).toBeNull();
      }
    });
  });
});
