// FIRST, for its effect: nothing shaped like a download link's token is
// written to this process's output (SCRUM-420). See log-redaction.ts.
import "./src/gateway/log-redaction-install";
import next from "next";
import express from "express";
import cookieParser from "cookie-parser";
import { markInterruptedRuns } from "./src/gateway/tests/store";
import { mountMcpEndpoint } from "./src/gateway/mcp-endpoint";
import { ConnectionPool } from "./src/gateway/pool";
import { createDb } from "@datatorag-mcp/db";
import { getEnv } from "@datatorag-mcp/config";
import { createMetadataRouter } from "./src/gateway/oauth/metadata";
import { createProtectedResourceRouter } from "./src/gateway/oauth/protected-resource";
import {
  closeSessionsForUser,
  registerSessionCloser,
  notifyToolsChangedForUser,
  type McpSessions,
} from "./src/gateway/mcp-session";
import { createRegisterRouter } from "./src/gateway/oauth/register";
import { createAuthorizeRouter } from "./src/gateway/oauth/authorize";
import { createConsentRouter } from "./src/gateway/oauth/consent";
import { createTokenRouter } from "./src/gateway/oauth/token";
import { metadataReadRecorder } from "./src/gateway/oauth/funnel-events";
import { createRevokeRouter } from "./src/gateway/oauth/revoke";
import { oauthRateLimit } from "./src/gateway/oauth/rate-limit";
import { createAuthRouter } from "./src/gateway/auth";
import { createApproveRouter } from "./src/gateway/approve-route";
import { createConnectLinkRouter } from "./src/gateway/connect-link-route";
import { connectLinkDone } from "./src/gateway/connect-elicitation";
import { getPluginManager } from "./src/lib/plugin-manager";
import { shutdownPosthog, trackFileDownload, trackHeldCallAnswered } from "./src/gateway/track";
import cron from "node-cron";
import { runDailyRollup } from "./src/gateway/usage/rollup";
import { dropConnectLinksQuietly, sweepConnectLinks } from "./src/gateway/connect-links";
import { settleEverybody } from "./src/gateway/billing/seats";
import { sweepInvites } from "./src/gateway/organizations/invites";
import { createJoinRouter } from "./src/gateway/organizations/join-route";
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
      sweepInvites(db).catch((err) =>
        console.error("[team-invites] sweep failed:", err instanceof Error ? err.message : err)
      );
      settleEverybody(db).catch((err) =>
        console.error("[seats] nightly pass failed:", err instanceof Error ? err.message : err)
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
      salt: env.LEADS_IP_SALT,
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

  // "Ask me first": where a user answers a held call. Before the catch-all
  // for the same reason.
  app.use(createApproveRouter(db, { baseUrl, onAnswer: (userId, answer) => void trackHeldCallAnswered(userId, answer) }));

  // Team invitations, before the catch-all for the same reason.
  app.use(createJoinRouter(db, { baseUrl }));

  // Session store: the one map, held here because the connect and revoke
  // routers and the session closer read it as well as the MCP endpoint. What
  // an entry binds is on its type (mcp-session.ts).
  const sessions: McpSessions = new Map();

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

  // The MCP endpoint: the bearer gate, discovery before sign-in, and the
  // session handler, mounted here so the routers above answer first and the
  // download links and the app below answer after. See mcp-endpoint.ts.
  mountMcpEndpoint(app, { db, pool, sessions, baseUrl, env }, { path: "/mcp", space: null });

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
