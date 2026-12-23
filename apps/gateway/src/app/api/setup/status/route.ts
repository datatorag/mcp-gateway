import { NextResponse } from "next/server";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { inSpace, PERSONAL_SPACE, personalAccountsOf, personalConnectionsOf } from "@/gateway/access/space";
import { withRoute } from "@/lib/with-route";
import { liveTokenConditions } from "@/lib/token-liveness";
import {
  connectedAccounts,
  oauthAccessTokens,
  oauthClients,
  serviceConnections,
  users,
} from "@datatorag-mcp/db";

export const dynamic = "force-dynamic";

// GET /api/setup/status — live onboarding checklist for the logged-in user.
// Polled by the dashboard so users can watch their agent connect in real time:
//   1. accountConnected  — at least one Google/Atlassian account linked
//   2. agentConnected    — an MCP client (not the web dashboard) has completed
//                          the OAuth flow and holds an access token in the
//                          personal space; a client signed in to an
//                          organization is not this checklist's agent
//   3. firstToolCallAt   — the agent has made a successful tool call
export const GET = withRoute(async (userId) => {
  const [accounts, legacy, agentToken, [user], clientNames] = await Promise.all([
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(connectedAccounts)
      .where(personalAccountsOf(userId)),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(serviceConnections)
      .where(personalConnectionsOf(userId)),
    db
      .select({
        clientName: oauthClients.clientName,
        createdAt: oauthAccessTokens.createdAt,
      })
      .from(oauthAccessTokens)
      .leftJoin(
        oauthClients,
        eq(oauthClients.clientId, oauthAccessTokens.clientId)
      )
      .where(
        and(
          eq(oauthAccessTokens.userId, userId),
          inSpace(oauthAccessTokens, PERSONAL_SPACE),
          // "web" is the dashboard's own session token — only a dynamically
          // registered MCP client proves the user's agent reached the gateway.
          ne(oauthAccessTokens.clientId, "web"),
          // Shared liveness definition — a revoked or expired client token
          // must not read as "connected".
          ...liveTokenConditions()
        )
      )
      .orderBy(desc(oauthAccessTokens.createdAt))
      .limit(1),
    db
      .select({ firstToolCallAt: users.firstToolCallAt })
      .from(users)
      .where(eq(users.id, userId)),
    // SCRUM-503: every client holding a live token, by its registered name,
    // for the "Add to your agent" block's connected marks. The same rows as
    // the one above, not just the newest.
    db
      .selectDistinct({ clientName: oauthClients.clientName })
      .from(oauthAccessTokens)
      .innerJoin(oauthClients, eq(oauthClients.clientId, oauthAccessTokens.clientId))
      .where(
        and(
          eq(oauthAccessTokens.userId, userId),
          inSpace(oauthAccessTokens, PERSONAL_SPACE),
          ne(oauthAccessTokens.clientId, "web"),
          ...liveTokenConditions()
        )
      ),
  ]);

  const agent = agentToken[0] ?? null;

  return NextResponse.json({
    accountConnected: accounts[0].n > 0 || legacy[0].n > 0,
    agentConnected: agent !== null,
    agentClientName: agent?.clientName ?? null,
    agentConnectedAt: agent?.createdAt ?? null,
    agentClientNames: clientNames
      .map((r) => r.clientName)
      .filter((name): name is string => typeof name === "string" && name !== ""),
    firstToolCallAt: user?.firstToolCallAt ?? null,
  });
});
