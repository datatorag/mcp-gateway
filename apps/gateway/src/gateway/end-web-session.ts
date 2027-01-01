import { and, eq } from "drizzle-orm";
import { hashToken } from "@datatorag-mcp/auth";
import { oauthAccessTokens, type Database } from "@datatorag-mcp/db";
import { SESSION_COOKIE } from "@/lib/cookies";
import { liveTokenConditions } from "../lib/token-liveness";
import { WEB_SESSION_CLIENT_ID } from "../lib/web-session";
import { inSpace, PERSONAL_SPACE } from "./access/space";
import { dropConnectLinksQuietly } from "./connect-links";
import { GWS_CONNECT_HINT_COOKIE } from "./connectors/google/oauth";
import { dropLinksForUser } from "./file-download";
import { dropHeldCallsForUser } from "./held-calls";

/** "Connect it here anyway", asked for (`armDuplicateAck` in `auth.ts`), and
 * then bound to one connect. */
export const DUP_ACK_PENDING_COOKIE = "dtr_dup_ack_pending";
export const DUP_ACK_COOKIE = "dtr_dup_ack";

/** Signs this browser out: ends its session, and clears what belongs to the
 * person signing out. The next person here must not find the account a refused
 * connect was tried with preselected on Google's screen, and must meet the
 * duplicate warning themselves (SCRUM-363). Answers whose session it was. */
export async function signOutBrowser(
  db: Database,
  req: { cookies?: Record<string, unknown> },
  res: { clearCookie: (name: string, options: object) => unknown }
): Promise<string | null> {
  const userId = await endWebSession(db, req.cookies?.[SESSION_COOKIE]);
  for (const name of [SESSION_COOKIE, GWS_CONNECT_HINT_COOKIE, DUP_ACK_PENDING_COOKIE, DUP_ACK_COOKIE]) {
    res.clearCookie(name, { path: "/" });
  }
  return userId;
}

/** End the dashboard session a cookie names, and answer whose it was. Only
 * what the cookie can sign in (`liveWebSessionUserId`): an MCP client's
 * token, a row of another space, or a session already ended is left alone. */
async function endWebSession(db: Database, sessionToken: unknown): Promise<string | null> {
  if (typeof sessionToken !== "string" || sessionToken === "") return null;
  const [ended] = await db
    .update(oauthAccessTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(oauthAccessTokens.tokenHash, hashToken(sessionToken)),
        eq(oauthAccessTokens.clientId, WEB_SESSION_CLIENT_ID),
        inSpace(oauthAccessTokens, PERSONAL_SPACE),
        ...liveTokenConditions()
      )
    )
    .returning({ userId: oauthAccessTokens.userId });
  if (!ended?.userId) return null;
  // Signing out takes the user's open download links with it (SCRUM-420),
  // and its connect links (SCRUM-466).
  dropLinksForUser(ended.userId);
  dropHeldCallsForUser(ended.userId);
  await dropConnectLinksQuietly(db, ended.userId);
  return ended.userId;
}
