import { and, eq, gt, isNull } from "drizzle-orm";
import type { Database, Tx } from "@datatorag-mcp/db";
import { oauthAccessTokens, oauthAuthorizationCodes, oauthConsents, oauthRefreshTokens } from "@datatorag-mcp/db";
import { WEB_SESSION_CLIENT_ID } from "@/lib/web-session";
import { inSpace, PERSONAL_SPACE, type Space } from "../access/space";
import { dropConnectLinksQuietly } from "../connect-links";
import { dropLinksForUser } from "../file-download";
import { dropHeldCallsForUser } from "../held-calls";
import { closeLiveSessionsForUser } from "../mcp-session";

/**
 * Revoke every live access token for one grant, scoped to (userId, clientId)
 * in one space.
 *
 * Both revocation triggers — the explicit /oauth/revoke call and refresh-token
 * replay detection — must kill the access-token half of the grant, or a revoked
 * client keeps a working bearer until its TTL. Scoping to the grant's clientId
 * leaves the "web" dashboard-session tokens untouched. Keeping this in one place
 * means a future revocation trigger can't forget the access-token half.
 *
 * `space` is the space of the refresh token that triggered it. The same
 * client can hold a grant from the same user in more than one space, and
 * ending one must leave the others' bearers working.
 */
export async function revokeAccessTokensForClient(
  tx: Tx,
  userId: string,
  clientId: string,
  space: Space
): Promise<void> {
  await tx
    .update(oauthAccessTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(oauthAccessTokens.userId, userId),
        eq(oauthAccessTokens.clientId, clientId),
        inSpace(oauthAccessTokens, space),
        isNull(oauthAccessTokens.revokedAt)
      )
    );
}

/**
 * The client ids that are DataToRAG's own and are never an app a user
 * approved. Dashboard sign-ins are stored under `"web"` in the same token
 * table as an MCP client's tokens, and the dashboard Agent acts inside that
 * session under the same id (`WEB_OAUTH_CLIENT_ID`); nothing else is minted
 * for it. An explicit list, so a second internal id is a line here and not a
 * condition somebody has to remember.
 */
export const INTERNAL_CLIENT_IDS: ReadonlySet<string> = new Set([WEB_SESSION_CLIENT_ID]);

/** Thrown when a grant to one of DataToRAG's own client ids is named. */
export class InternalClientError extends Error {
  constructor() {
    super("this client id is DataToRAG's own and is not an approved app");
    this.name = "InternalClientError";
  }
}

export type EndedGrant = {
  /** Whether anything was there to end. */
  removed: boolean;
  refreshTokensRevoked: number;
  accessTokensRevoked: number;
  /** Authorization codes issued and not yet exchanged, now spent. */
  codesInvalidated: number;
  approvalRemoved: boolean;
  /** How many of the user's live MCP sessions were closed; 0 when nothing
   * was removed; null when this process has no server to close them. */
  sessionsClosed: number | null;
};

/**
 * End one user's grant to one client: the Connections page's Remove.
 *
 * In one transaction, after locking the client's live refresh tokens so a
 * refresh in flight finishes first and its new token is revoked too: every
 * refresh token of (user, client) that is not
 * already revoked, in every family (a client that signed in twice holds two),
 * every access token of (user, client) that is not already revoked, every
 * authorization code of (user, client) that is unused and unexpired, and the
 * remembered approval, so the client's next sign-in shows the approval page
 * again. Every statement is scoped by the user, the client id, and the
 * space, which is the personal one unless named: a grant the same client
 * holds in another space is a different grant, and nothing of it is read,
 * locked, revoked, or removed here.
 *
 * The codes are marked used (`usedAt`), the state the token endpoint already
 * refuses: its exchange matches a code only where `usedAt` is null. Without
 * that, a code issued in the ten minutes before Remove could still be
 * exchanged for fresh tokens afterwards.
 *
 * After the commit, and only when something was removed: the user's download
 * and upload links and connect links are dropped, and the user's live MCP
 * sessions are closed, as a revoke at `/oauth/revoke` does. Closing is per
 * user, so the user's other clients re-initialize on their next request
 * with bearers that still work; the removed one cannot.
 *
 * Refuses `INTERNAL_CLIENT_IDS` before anything is read: the dashboard's own
 * session must never be ended from here.
 */
/** How many times Remove takes the grant's refresh token locks before it
 * revokes regardless. One pass is enough unless a refresh lands meanwhile. */
const LOCK_ATTEMPTS = 10;

export async function endGrantForClient(
  db: Database,
  userId: string,
  clientId: string,
  space: Space = PERSONAL_SPACE
): Promise<EndedGrant> {
  if (INTERNAL_CLIENT_IDS.has(clientId)) throw new InternalClientError();

  const counts = await db.transaction(async (tx) => {
    // Lock first, until every live refresh token of the grant is ours. A
    // refresh in flight holds the lock on the token it was shown and inserts
    // the next one; under read committed, a statement that waits on that
    // lock still works from the snapshot it started with and never sees the
    // new row. So the lock is taken again until a fresh read finds no live
    // token that is not locked here. From then on no refresh can issue a
    // token for this grant (each one must lock a live token first), and the
    // revoke below sees everything. A refresh that arrives meanwhile waits for
    // the revoke and finds its token revoked. Ordered by id so two removals of
    // the same grant cannot deadlock. The bound only stops a client that
    // refreshes without pause from holding Remove open.
    // Codes first. An exchange in flight claims its code and issues the
    // tokens in one transaction, holding the code's row until they are
    // committed; waiting on that row here means the token reads below see
    // what it issued. An exchange that comes after this lock waits for the
    // revoke and finds its code spent. No expiry filter on this lock: a code
    // claimed in its last moments may expire before this runs, and the lock
    // must still wait on the exchange holding it.
    await tx
      .select({ id: oauthAuthorizationCodes.id })
      .from(oauthAuthorizationCodes)
      .where(
        and(
          eq(oauthAuthorizationCodes.userId, userId),
          eq(oauthAuthorizationCodes.clientId, clientId),
          inSpace(oauthAuthorizationCodes, space),
          isNull(oauthAuthorizationCodes.usedAt)
        )
      )
      .orderBy(oauthAuthorizationCodes.id)
      .for("update");
    const liveRefresh = and(
      eq(oauthRefreshTokens.userId, userId),
      eq(oauthRefreshTokens.clientId, clientId),
      inSpace(oauthRefreshTokens, space),
      isNull(oauthRefreshTokens.revokedAt)
    );
    const held = new Set<string>();
    for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
      const locked = await tx
        .select({ id: oauthRefreshTokens.id })
        .from(oauthRefreshTokens)
        .where(liveRefresh)
        .orderBy(oauthRefreshTokens.id)
        .for("update");
      for (const row of locked) held.add(row.id);
      const live = await tx.select({ id: oauthRefreshTokens.id }).from(oauthRefreshTokens).where(liveRefresh);
      if (live.every((row) => held.has(row.id))) break;
    }
    const now = new Date();
    const refresh = await tx
      .update(oauthRefreshTokens)
      .set({ revokedAt: now })
      .where(liveRefresh)
      .returning({ id: oauthRefreshTokens.id });
    // The same rows `revokeAccessTokensForClient` revokes, counted.
    const access = await tx
      .update(oauthAccessTokens)
      .set({ revokedAt: now })
      .where(
        and(
          eq(oauthAccessTokens.userId, userId),
          eq(oauthAccessTokens.clientId, clientId),
          inSpace(oauthAccessTokens, space),
          isNull(oauthAccessTokens.revokedAt)
        )
      )
      .returning({ id: oauthAccessTokens.id });
    const codes = await tx
      .update(oauthAuthorizationCodes)
      .set({ usedAt: now })
      .where(
        and(
          eq(oauthAuthorizationCodes.userId, userId),
          eq(oauthAuthorizationCodes.clientId, clientId),
          inSpace(oauthAuthorizationCodes, space),
          isNull(oauthAuthorizationCodes.usedAt),
          gt(oauthAuthorizationCodes.expiresAt, now)
        )
      )
      .returning({ id: oauthAuthorizationCodes.id });
    const approval = await tx
      .delete(oauthConsents)
      .where(
        and(eq(oauthConsents.userId, userId), eq(oauthConsents.clientId, clientId), inSpace(oauthConsents, space))
      )
      .returning({ id: oauthConsents.id });
    return {
      refreshTokensRevoked: refresh.length,
      accessTokensRevoked: access.length,
      codesInvalidated: codes.length,
      approvalRemoved: approval.length > 0,
    };
  });

  const removed =
    counts.refreshTokensRevoked > 0 ||
    counts.accessTokensRevoked > 0 ||
    counts.codesInvalidated > 0 ||
    counts.approvalRemoved;
  if (!removed) return { removed, ...counts, sessionsClosed: 0 };

  dropLinksForUser(userId);
  dropHeldCallsForUser(userId);
  await dropConnectLinksQuietly(db, userId);
  const sessionsClosed = await closeLiveSessionsForUser(userId);
  return { removed, ...counts, sessionsClosed };
}
