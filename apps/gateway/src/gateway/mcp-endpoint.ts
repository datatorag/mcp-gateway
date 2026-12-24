/**
 * The MCP endpoint: the bearer check before the body is parsed, discovery
 * before sign-in, session routing (a new session on initialize, a known
 * session handed to its transport, the 404 for a session id this process does
 * not hold), and the events, log lines, and timings each request leaves.
 *
 * One function mounts all of it on an app at one path. `server.ts` calls it
 * once, for `/mcp`, and a test mounts the same function to drive the handler
 * a client reaches.
 */
import express, { type Express, type Response } from "express";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Database } from "@datatorag-mcp/db";
import type { Env } from "@datatorag-mcp/config";
import {
  BUILT_IN_TOOLS,
  isPublicBuiltin,
  MCP_SERVER_CAPABILITIES,
  MCP_SERVER_INFO,
  createMcpServer,
  listedPrompts,
  listedTools,
} from "./mcp-server";
import { cachedFor, createOpenDiscovery, openDiscoveryRequest, publicInstructionsFor } from "./open-discovery";
import { listPublicToolRows } from "./user-tools";
import { getAllSkills } from "../lib/skills";
import { PUBLIC_SERVICE_IDS } from "../app/dashboard/connections/service-registry";
import type { ConnectionPool } from "./pool";
import { PROTECTED_RESOURCE_PATH } from "./oauth/protected-resource";
import { classifyMcpRequest, type McpSessions } from "./mcp-session";
import { serverInstructions } from "./server-instructions";
import { sendMcpUnauthorized } from "./mcp-unauthorized";
import { launchedServiceIds, offeredServiceIdsFor } from "./service-launch";
import { mcpBearerGate, resolveBearer, type McpAuthState } from "./bearer-auth";
import { authFailureContext } from "./auth-failure-context";
import {
  extractClientInfo,
  trackMcpRequestReceived,
  trackMcpSessionInitialized,
  trackMcpAuthFailed,
  trackMcpDiscovery,
} from "./mcp-analytics";
import { recordSessionStart } from "./session-starts";
import {
  isStaleSession,
  poolStats,
  requestTimingProps,
  timingProps,
  type McpRequestTiming,
  type PhaseTimings,
} from "./mcp-timings";

/** What the endpoint reads and writes that it does not own. */
export type McpEndpointDeps = {
  db: Database;
  /** The pool of plugin connections every session's server shares. */
  pool: ConnectionPool;
  /** The process's one session map. The caller holds it, because closing a
   * user's sessions and telling them their tool list changed read it too. */
  sessions: McpSessions;
  /** The gateway's public origin, as it appears in the 401's challenge, in
   * links, and in the discovery answer. */
  baseUrl: string;
  env: Pick<Env, "LEADS_IP_SALT" | "GATEWAY_SHA">;
};

/** Where the endpoint is mounted. `space` is the space the address serves:
 * null is the personal space, and no other value exists. Every session
 * started at the address records it. */
export type McpEndpointMount = {
  path: string;
  space: null;
};

/**
 * Mounts the endpoint on `app` at `at.path`: the bearer gate as middleware on
 * the path, then one handler for every method. Registers nothing else, so
 * what the app mounts before and after this call keeps its order around it.
 */
export function mountMcpEndpoint(app: Express, deps: McpEndpointDeps, at: McpEndpointMount): void {
  const { db, pool, sessions, baseUrl, env } = deps;

  /**
   * Validate a Bearer: an OAuth access token, the only credential (SCRUM-451).
   * The row is fetched without liveness conditions so a reject can be
   * classified (expired/revoked rows still name their owner); acceptance is
   * exactly isTokenLive. See bearer-auth.ts.
   */
  const validateBearer = (rawToken: string) => resolveBearer(db, rawToken);

  // The metadata document every 401 here points at.
  const resourceMetadataUrl = `${baseUrl}${PROTECTED_RESOURCE_PATH}`;

  // RFC 9728 §5.1 / MCP auth: every /mcp 401 carries a WWW-Authenticate
  // challenge pointing at the protected-resource metadata so the client can
  // discover the auth server. `challengeParams` prepends RFC 6750 error
  // params (e.g. `error="invalid_token"`) for the expired/invalid case.
  function send401(
    res: Response,
    error: string,
    challengeParams: string[] = []
  ) {
    sendMcpUnauthorized(res, { resourceMetadataUrl, baseUrl }, error, challengeParams);
  }

  // SCRUM-481: discovery before sign-in. The open list is what a new user
  // gets once each public service is connected, and nothing user-scoped;
  // read at most once a minute, since anyone can ask for it.
  const publicBuiltins = BUILT_IN_TOOLS.filter(isPublicBuiltin);
  const openDiscovery = createOpenDiscovery({
    baseUrl,
    salt: env.LEADS_IP_SALT,
    serverSha: env.GATEWAY_SHA,
    listTools: cachedFor(60_000, async () => listedTools(await listPublicToolRows(db), publicBuiltins)),
    listPrompts: async () => listedPrompts(await getAllSkills(null)),
    instructions: cachedFor(60_000, () =>
      publicInstructionsFor(() => launchedServiceIds(db), PUBLIC_SERVICE_IDS, serverInstructions)
    ),
    serverInfo: MCP_SERVER_INFO,
    capabilities: MCP_SERVER_CAPABILITIES,
    track: (d) => void trackMcpDiscovery(db, d),
  });

  // The bearer is checked before the body is parsed, so only an
  // authenticated caller gets the larger limit a file in a tool call needs
  // (SCRUM-437). Everyone else is parsed at the default, as before.
  // Connect timings: the gate is also where a request's timing starts, with the pool as
  // found then (see mcp-timings.ts).
  app.use(
    at.path,
    mcpBearerGate(
      validateBearer,
      { authed: express.json({ limit: "2mb" }), unauthed: express.json() },
      { poolStats: () => poolStats(db) }
    )
  );

  app.all(at.path, async (req, res) => {
    const authState = res.locals.mcpAuth as McpAuthState;
    // Client name/version only ride on initialize POSTs; {} otherwise. The
    // body itself is never captured — see mcp-analytics.ts.
    const clientInfo = extractClientInfo(req.body);
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    // Connect timings: entry time, pool and bearer time, recorded by the gate. The
    // phases the handler measures itself (launch, admin) go in `phases`.
    const timing = res.locals.mcpTiming as McpRequestTiming | undefined;
    const phases: PhaseTimings = {};
    // The session this id names, if this process holds one. A Map read.
    const held = sessionId !== undefined ? sessions.get(sessionId) : undefined;

    // Every request that reaches the endpoint gets captured, authenticated
    // or not — the copy_mcp_config → tool_call gap was invisible before.
    // Called at the hand-off: total_ms is taken at the call, right
    // before the response goes to the transport or is written here.
    const receiveRequest = (
      userId: string | null,
      action: ReturnType<typeof classifyMcpRequest>,
      flags: { authenticated: boolean; openDiscovery?: boolean } = { authenticated: false }
    ) =>
      void trackMcpRequestReceived(db, {
        userId,
        ...flags,
        action,
        method: req.method,
        clientName: clientInfo.name,
        clientVersion: clientInfo.version,
        timing: requestTimingProps(timing, phases, isStaleSession(sessionId, held, userId)),
      });
    // For rejected requests the true session action is unknowable (session
    // ownership needs a user) — classify with known:false as best effort.
    const unauthAction = () =>
      classifyMcpRequest({ method: req.method, sessionId, known: false });

    // SCRUM-464: who a refused caller was, for the event and for one log
    // line, both without a token, a token hash or an email.
    const refusal = (reason: string, userId: string | null) => {
      const context = authFailureContext(req, authState, clientInfo, env.LEADS_IP_SALT);
      console.log(`[mcp-auth] refused ${JSON.stringify({ reason, http_method: req.method, ...context })}`);
      return { userId, method: req.method, context };
    };

    if (authState.header === "missing") {
      // SCRUM-481: no bearer and one discovery message: answered, stateless.
      // Everything else without a bearer keeps the 401 below.
      const openMethod = openDiscoveryRequest(req);
      if (openMethod) {
        receiveRequest(null, unauthAction(), { authenticated: false, openDiscovery: true });
        await openDiscovery.handle(req, res, openMethod);
        return;
      }
      receiveRequest(null, unauthAction());
      void trackMcpAuthFailed(db, { reason: "missing_credential", ...refusal("missing_credential", null) });
      send401(res, "unauthorized");
      return;
    }

    const auth = authState.auth;
    if (!auth.ok) {
      receiveRequest(auth.userId, unauthAction());
      void trackMcpAuthFailed(db, { reason: auth.reason, ...refusal(auth.reason, auth.userId) });
      send401(res, "invalid_token", [
        `error="invalid_token"`,
        `error_description="The access token is invalid or expired"`,
      ]);
      return;
    }

    // "known" requires ownership: a session initialized by another user's
    // bearer classifies as unknown_session (404), same as a stale id.
    const session = held;
    const action = classifyMcpRequest({
      method: req.method,
      sessionId,
      known: session !== undefined && session.userId === auth.userId,
    });
    const received = () => receiveRequest(auth.userId, action, { authenticated: true });

    // Existing session — route GET/DELETE/POST to the stored transport
    if (action === "route" && session) {
      received();
      await session.transport.handleRequest(req, res, req.body);
      return;
    }

    // Stale session id (e.g. the map was wiped by a deploy/restart) — per the
    // MCP Streamable HTTP spec this is a 404, and the client transparently
    // re-initializes with the same (still-valid, Postgres-backed) bearer.
    // SCRUM-23: anything else here makes clients surface "session expired".
    if (action === "unknown_session") {
      received();
      res.status(404).json({ error: "session_not_found" });
      return;
    }

    // New session — only POST can initialize
    if (action === "initialize") {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { server, transport, userId: auth.userId, organizationId: at.space });
          // The handshake actually completed — the first hard evidence a
          // client ever reached us. Fire-and-forget like every capture here.
          void trackMcpSessionInitialized(db, auth.userId, {
            clientName: clientInfo.name,
            clientVersion: clientInfo.version,
            elicitationForm: clientInfo.elicitationForm,
            elicitationUrl: clientInfo.elicitationUrl,
            // Connect timings: the same numbers as this request's mcp_request_received,
            // whose total_ms was taken just before the transport got it.
            timing: { ...timingProps({ bearerMs: timing?.bearerMs, ...phases }), ...(timing?.pool ?? {}) },
          });
          // SCRUM-466: what each client can be asked through, in the log
          // too. Names a client, never a user.
          console.log(
            `[mcp] session started ${JSON.stringify({
              client_name: clientInfo.name ?? null,
              client_version: clientInfo.version ?? null,
              protocol_version: clientInfo.protocolVersion ?? null,
              elicitation_form: clientInfo.elicitationForm ?? false,
              elicitation_url: clientInfo.elicitationUrl ?? false,
            })}`
          );
          // SCRUM-164: the same start in Postgres, against the accounts the
          // session would use, so a dead grant shows per connection. One
          // statement, fire-and-forget like the capture above.
          void recordSessionStart(db, auth.userId, clientInfo.name);
        },
      });

      transport.onclose = () => {
        if (transport.sessionId) {
          sessions.delete(transport.sessionId);
        }
      };

      let server: ReturnType<typeof createMcpServer>;
      try {
        server = createMcpServer(auth.userId, db, pool, {
          baseUrl,
          clientId: auth.clientId,
          protocolVersion: clientInfo.protocolVersion,
          instructions: serverInstructions(await offeredServiceIdsFor(db, auth.userId, phases)),
        });
        await server.connect(transport);
      } finally {
        // Captured even if the setup above throws, as it was before.
        received();
      }

      await transport.handleRequest(req, res, req.body);
      return;
    }

    // action === "bad_request": no session id and not an initialize POST
    received();
    res.status(400).json({ error: "Invalid or missing session" });
  });
}
