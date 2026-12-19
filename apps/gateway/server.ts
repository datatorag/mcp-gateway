// FIRST, for its effect: nothing shaped like a download link's token is
// written to this process's output (SCRUM-420). See log-redaction.ts.
import "./src/gateway/log-redaction-install";
import next from "next";
import express from "express";
import cookieParser from "cookie-parser";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { markInterruptedRuns } from "./src/gateway/tests/store";
import {
  BUILT_IN_TOOLS,
  isPublicBuiltin,
  MCP_SERVER_CAPABILITIES,
  MCP_SERVER_INFO,
  createMcpServer,
  listedPrompts,
  listedTools,
} from "./src/gateway/mcp-server";
import { cachedFor, createOpenDiscovery, openDiscoveryRequest, publicInstructionsFor } from "./src/gateway/open-discovery";
import { listPublicToolRows } from "./src/gateway/user-tools";
import { getAllSkills } from "./src/lib/skills";
import { PUBLIC_SERVICE_IDS } from "./src/app/dashboard/connections/service-registry";
import { ConnectionPool } from "./src/gateway/pool";
import { createDb } from "@datatorag-mcp/db";
import { getEnv } from "@datatorag-mcp/config";
import { createMetadataRouter } from "./src/gateway/oauth/metadata";
import {
  createProtectedResourceRouter,
  PROTECTED_RESOURCE_PATH,
} from "./src/gateway/oauth/protected-resource";
import {
  classifyMcpRequest,
  closeSessionsForUser,
  registerSessionCloser,
  notifyToolsChangedForUser,
} from "./src/gateway/mcp-session";
import { createRegisterRouter } from "./src/gateway/oauth/register";
import { createAuthorizeRouter } from "./src/gateway/oauth/authorize";
import { createConsentRouter } from "./src/gateway/oauth/consent";
import { createTokenRouter } from "./src/gateway/oauth/token";
import { metadataReadRecorder } from "./src/gateway/oauth/funnel-events";
import { createRevokeRouter } from "./src/gateway/oauth/revoke";
import { oauthRateLimit } from "./src/gateway/oauth/rate-limit";
import { createAuthRouter } from "./src/gateway/auth";
import { createConnectLinkRouter } from "./src/gateway/connect-link-route";
import { serverInstructions } from "./src/gateway/server-instructions";
import { connectLinkDone } from "./src/gateway/connect-elicitation";
import { sendMcpUnauthorized } from "./src/gateway/mcp-unauthorized";
import { launchedServiceIds, offeredServiceIdsFor } from "./src/gateway/service-launch";
import { getPluginManager } from "./src/lib/plugin-manager";
import { mcpBearerGate, resolveBearer, type McpAuthState } from "./src/gateway/bearer-auth";
import { authFailureContext } from "./src/gateway/auth-failure-context";
import { shutdownPosthog, trackFileDownload } from "./src/gateway/track";
import {
  extractClientInfo,
  trackMcpRequestReceived,
  trackMcpSessionInitialized,
  trackMcpAuthFailed,
  trackMcpDiscovery,
} from "./src/gateway/mcp-analytics";
import { recordSessionStart } from "./src/gateway/session-starts";
import {
  isStaleSession,
  poolStats,
  requestTimingProps,
  timingProps,
  type McpRequestTiming,
  type PhaseTimings,
} from "./src/gateway/mcp-timings";
import cron from "node-cron";
import { runDailyRollup } from "./src/gateway/usage/rollup";
import { dropConnectLinksQuietly, sweepConnectLinks } from "./src/gateway/connect-links";
import { runDailyDigest } from "./src/gateway/digest";
import { runDueSchedules } from "./src/gateway/skills/scheduler";
import { seedPublishedSkills, skillReader } from "./src/gateway/skills/catalogue-store";
import { setSkillReader } from "./src/lib/skills";
import { healthBody, ipSaltState } from "./src/gateway/health";
import { posthogState } from "./src/lib/posthog-server";
import { runNoActivationFollowup } from "./src/gateway/lifecycle";
import { securityHeaders } from "./src/gateway/security-headers";
import { captureEntry } from "./src/gateway/attribution";
import { createFileDownloadRouter, quietDecodeErrors } from "./src/gateway/file-download-route";
import { assertHeldUploadCeiling } from "./src/gateway/file-download";
import { embeddedMigration, guardMigrations } from "./src/gateway/migration-guard";

const dev = process.env.NODE_ENV !== "production";

// Defined by tsup.config.ts at build time: the newest journal entry, as JSON.
declare const __LATEST_MIGRATION__: string | undefined;

async function main() {
  // Held uploads live in this process's memory (SCRUM-437). A ceiling set
  // above a quarter of the machine stops the start, not a later upload.
  assertHeldUploadCeiling();
  const nextApp = next({ dev });
  const handle = nextApp.getRequestHandler();
  await nextApp.prepare();

  const env = getEnv();
  // One boot line on the analytics state (SCRUM-228); /health carries the
  // same answer for anything that reads state rather than logs.
  const analytics = posthogState();
  console.log(`[posthog] analytics ${analytics.analytics}: ${analytics.analytics_reason}`);
  // SCRUM-76: the salt every salted key needs, by name and never by value.
  // Without it those keys are null, which nothing else reports.
  console.log(`[config] LEADS_IP_SALT ${ipSaltState(env.LEADS_IP_SALT)}`);
  const db = createDb(env.DATABASE_URL);
  // Before anything reads or writes the database, and long before listen:
  // an image started ahead of its migration exits here with one line, so
  // /health never answers and the deploy rolls back. Production only (local
  // dev often points at a stale branch); a failing check warns and boots.
  await guardMigrations({
    db,
    expected: embeddedMigration(
      typeof __LATEST_MIGRATION__ === "undefined" ? undefined : __LATEST_MIGRATION__
    ),
    production: !dev,
  });
  const pool = new ConnectionPool();
  const baseUrl = env.GATEWAY_BASE_URL;

  // The skill catalogue (SCRUM-226): seed the published files into the table
  // and point every read at it. A failure here is logged and the process
  // serves the parsed files, which ship in the image, so the public skill
  // pages never depend on this succeeding.
  try {
    const seeded = await seedPublishedSkills(db);
    setSkillReader(skillReader(db));
    console.log(
      `[skills] seeded published skills: ${seeded.inserted} new, ${seeded.unchanged} unchanged, ${seeded.retired} retired`
    );
  } catch (err) {
    console.error("[skills] seeding failed; serving the published files", err);
  }

  // Initialize plugin manager and start all active plugins. Alongside it:
  // a test run dies with the process that started it (SCRUM-303), and its
  // row would otherwise stay `running` and hold the one-run claim forever.
  // The two are independent, so boot does not wait for one before the
  // other. Best effort: a failure marking runs must not stop the server.
  const pluginManager = getPluginManager(db);
  await Promise.all([
    pluginManager.startAll(),
    markInterruptedRuns(db).catch((err) =>
      console.error("[test-runner] could not mark interrupted runs:", err)
    ),
  ]);

  const rollupJob = cron.schedule(
    "0 2 * * *",
    () => {
      runDailyRollup(db).catch((err) =>
        console.error("[rollup] failed", err)
      );
      sweepConnectLinks(db).catch((err) =>
        console.error("[connect-links] sweep failed", err)
      );
    },
    { timezone: "UTC" }
  );

  // Daily business digest to Slack — 8:52am Pacific, pinned (survives DST)
  const digestJob = cron.schedule(
    "52 8 * * *",
    () => {
      runDailyDigest(db).catch((err) =>
        console.error("[digest] failed", err)
      );
    },
    { timezone: "America/Los_Angeles" }
  );

  // No-activation follow-up email — 9:15am Pacific (a normal send hour,
  // after the 8:52 digest so ops sees the day's numbers first)
  const followupJob = cron.schedule(
    "15 9 * * *",
    () => {
      runNoActivationFollowup(db).catch((err) =>
        console.error("[lifecycle] follow-up run failed", err)
      );
    },
    { timezone: "America/Los_Angeles" }
  );

  // Scheduled skill runs (SCRUM-225): a tick every minute, in UTC because
  // each schedule carries its own zone. Safe to run twice: the claim in the
  // store gives every due row to exactly one tick.
  const skillsJob = cron.schedule(
    "* * * * *",
    () => {
      runDueSchedules(db).catch((err) =>
        console.error("[skills] scheduler tick failed", err)
      );
    },
    { timezone: "UTC" }
  );

  const shutdown = async () => {
    console.log("Shutting down...");
    rollupJob.stop();
    digestJob.stop();
    followupJob.stop();
    skillsJob.stop();
    await pluginManager.stopAll();
    await pool.drain();
    await shutdownPosthog();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  const app = express();

  // FIRST, before anything that can produce a response. The dashboard renders
  // tool-approval prompts, and an approval gate that can be framed is a
  // decoration. See the module for why both headers and why 'none'.
  app.use(securityHeaders);

  app.use(cookieParser());

  // SCRUM-88: where a visitor came from is recorded at their first landing,
  // so a sign-in that skips the click decorator still carries it.
  app.use(captureEntry(baseUrl.startsWith("https")));

  // Per-IP rate limit on all /oauth traffic — fail fast before body parsing.
  app.use(
    "/oauth",
    oauthRateLimit,
    express.json(),
    express.urlencoded({ extended: true })
  );

  // Dashboard auth (Google login -> session cookie)
  app.use(
    createAuthRouter(db, {
      googleClientId: env.GOOGLE_CLIENT_ID,
      googleClientSecret: env.GOOGLE_CLIENT_SECRET,
      gwsClientId: env.GOOGLE_GWS_CLIENT_ID,
      gwsClientSecret: env.GOOGLE_GWS_CLIENT_SECRET,
      atlassianClientId: env.ATLASSIAN_CLIENT_ID,
      atlassianClientSecret: env.ATLASSIAN_CLIENT_SECRET,
      notionClientId: env.NOTION_OAUTH_CLIENT_ID,
      notionClientSecret: env.NOTION_OAUTH_CLIENT_SECRET,
      brevoClientId: env.BREVO_OAUTH_CLIENT_ID,
      brevoClientSecret: env.BREVO_OAUTH_CLIENT_SECRET,
      slackClientId: env.SLACK_CONNECTOR_CLIENT_ID,
      slackClientSecret: env.SLACK_CONNECTOR_CLIENT_SECRET,
      slackTeamId: env.SLACK_CONNECTOR_TEAM_ID,
      baseUrl,
      // SCRUM-466: a connect changes which tools the user's sessions list.
      onConnected: ({ userId, link }) => {
        void notifyToolsChangedForUser(sessions, userId);
        // Mark the link used, and clear the client's prompt for it if one is up.
        if (link) void connectLinkDone(db, link.id);
      },
    })
  );

  // SCRUM-466: one-click connect links, before the catch-all so the app never
  // sees a path with a token in it.
  app.use(createConnectLinkRouter(db, { baseUrl }));

  // Session store. userId binds each session to the bearer that initialized
  // it — a session id presented with a different user's (valid) bearer is
  // treated as unknown (404), so a leaked session UUID can't route into
  // another user's McpServer.
  const sessions = new Map<
    string,
    {
      server: ReturnType<typeof createMcpServer>;
      transport: StreamableHTTPServerTransport;
      userId: string;
    }
  >();

  // The Connections page's Remove runs in the app bundle and cannot reach
  // this map, so it closes a user's sessions through this.
  registerSessionCloser((userId) => closeSessionsForUser(sessions, userId));

  // OAuth2 authorization server routes (MCP clients only)
  // SCRUM-518: every read of a metadata document, served or not, so a
  // client that stops before registering still shows where it stopped.
  app.use(metadataReadRecorder({ salt: env.LEADS_IP_SALT }));
  app.use(createMetadataRouter(baseUrl));
  app.use(createProtectedResourceRouter(baseUrl));
  app.use(createRegisterRouter(db, { salt: env.LEADS_IP_SALT }));
  app.use(
    createAuthorizeRouter(db, {
      googleClientId: env.GOOGLE_CLIENT_ID,
      googleClientSecret: env.GOOGLE_CLIENT_SECRET,
      baseUrl,
      salt: env.LEADS_IP_SALT,
    })
  );
  // SCRUM-373: the Approve and Deny answers to the consent page.
  app.use(createConsentRouter(db, { baseUrl, salt: env.LEADS_IP_SALT }));
  app.use(createTokenRouter(db, { salt: env.LEADS_IP_SALT }));
  app.use(
    createRevokeRouter(db, {
      // SEC-8: DB-side revocation 401s new requests, but an already-open SSE
      // stream keeps flowing — close the user's live sessions too. Clients
      // whose bearers are still valid silently re-initialize (404 path).
      onRevoked: (userId) => {
        void closeSessionsForUser(sessions, userId).then((n) => {
          if (n > 0)
            console.log(`[revoke] closed ${n} live MCP session(s) for user=${userId}`);
        });
        // A revoked grant takes the user's connect links with it (SCRUM-466).
        void dropConnectLinksQuietly(db, userId);
      },
    })
  );

  // SCRUM-228: carries the analytics state with its reason, so a box that
  // went quiet is a readable "off", never an absence somebody has to notice.
  app.get("/health", (_req, res) => {
    res.json(healthBody(pluginManager.pluginStatus(), env.LEADS_IP_SALT));
  });

  /**
   * Validate a Bearer: an OAuth access token, the only credential (SCRUM-451).
   * The row is fetched without liveness conditions so a reject can be
   * classified (expired/revoked rows still name their owner); acceptance is
   * exactly isTokenLive. See bearer-auth.ts.
   */
  const validateBearer = (rawToken: string) => resolveBearer(db, rawToken);

  // MCP endpoint
  const resourceMetadataUrl = `${baseUrl}${PROTECTED_RESOURCE_PATH}`;

  // RFC 9728 §5.1 / MCP auth: every /mcp 401 carries a WWW-Authenticate
  // challenge pointing at the protected-resource metadata so the client can
  // discover the auth server. `challengeParams` prepends RFC 6750 error
  // params (e.g. `error="invalid_token"`) for the expired/invalid case.
  function send401(
    res: express.Response,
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
    "/mcp",
    mcpBearerGate(
      validateBearer,
      { authed: express.json({ limit: "2mb" }), unauthed: express.json() },
      { poolStats: () => poolStats(db) }
    )
  );

  app.all("/mcp", async (req, res) => {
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
          sessions.set(id, { server, transport, userId: auth.userId });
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

  // SCRUM-420: download links. Before the catch-all, so the app never sees
  // a path with a token in it.
  app.use(
    createFileDownloadRouter({
      db,
      baseUrl,
      onSent: (event) => void trackFileDownload(db, event),
    })
  );

  // Next.js handles all other routes (pages, API routes, static assets)
  app.all("/{*path}", (req, res) => {
    return handle(req, res);
  });

  // Last: a path that cannot be decoded is not printed (SCRUM-420).
  app.use(quietDecodeErrors);

  const port = env.GATEWAY_PORT;
  app.listen(port, () => {
    console.log(`DataToRAG MCP listening on port ${port}`);
    console.log(
      `OAuth metadata: ${baseUrl}/.well-known/oauth-authorization-server`
    );
  });
}

main().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
