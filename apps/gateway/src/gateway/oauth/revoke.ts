import { dropLinksForUser } from "../file-download";
import { dropHeldCallsForUser } from "../held-calls";
import { Router } from "express";
import { and, eq, isNull } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { oauthAccessTokens, oauthRefreshTokens } from "@datatorag-mcp/db";
import { hashToken, safeStringEqual } from "@datatorag-mcp/auth";
import { getPosthog } from "../../lib/posthog-server";
import { EVENTS } from "../../lib/analytics";
import { liveTokenConditions } from "../../lib/token-liveness";
import { resolveUserEmail, identityProps } from "../user-email";
import { inSpace, PERSONAL_SPACE, type Space } from "../access/space";
import { INTERNAL_CLIENT_IDS, revokeAccessTokensForClient } from "./grants";

type Tx = Parameters<typeof revokeAccessTokensForClient>[0];

/** What a revoke ended. An access token belongs to no refresh family. */
type Revoked = { userId: string; clientId: string; familyId: string | null };

/** End one live access token of a client, and only it: the client keeps its
 * refresh token, which it revokes by presenting that. The user's open links
 * and live sessions are left alone too: a client may do this after every
 * refresh, and they belong to the user's other clients as well. A dashboard session is
 * in the same table and is not a client's, so it is unknown here. */
async function revokeAccessToken(tx: Tx, hash: string, clientId: string, space: Space): Promise<Revoked | null> {
  const [row] = await tx
    .select({ id: oauthAccessTokens.id, userId: oauthAccessTokens.userId, clientId: oauthAccessTokens.clientId })
    .from(oauthAccessTokens)
    .where(
      and(
        eq(oauthAccessTokens.tokenHash, hash),
        inSpace(oauthAccessTokens, space),
        ...liveTokenConditions()
      )
    )
    .for("update")
    .limit(1);
  if (!row || INTERNAL_CLIENT_IDS.has(row.clientId) || !safeStringEqual(row.clientId, clientId)) return null;
  await tx.update(oauthAccessTokens).set({ revokedAt: new Date() }).where(eq(oauthAccessTokens.id, row.id));
  return { userId: row.userId, clientId: row.clientId, familyId: null };
}

/**
 * RFC 7009 — OAuth 2.0 Token Revocation
 * Always returns 200 to avoid leaking token validity. A refresh token ends its
 * grant; an access token ends itself.
 *
 * `onRevoked` fires (after the transaction commits) with the userId whose
 * grant was revoked, so for a refresh token only. server.ts uses it to tear
 * down the user's live MCP sessions/SSE streams (SEC-8), which DB-side
 * revocation alone can't reach.
 *
 * The endpoint serves one space, the personal one unless `space` names
 * another. A token of any other space is unknown to it: the lookup
 * does not find the row, so nothing is revoked, `onRevoked` does not fire,
 * and the answer is the same 200.
 */
export function createRevokeRouter(
  db: Database,
  opts?: { onRevoked?: (userId: string) => void; space?: Space }
): Router {
  const router = Router();
  const space = opts?.space ?? PERSONAL_SPACE;

  router.post("/oauth/revoke", async (req, res) => {
    const { token, client_id } = req.body ?? {};

    if (typeof token !== "string" || !token || typeof client_id !== "string" || !client_id) {
      // RFC: still 200, do not leak info to malformed callers.
      res.status(200).send();
      return;
    }

    const hash = hashToken(token);

    const revoked = await db.transaction(async (tx): Promise<Revoked | null> => {
      const [row] = await tx
        .select()
        .from(oauthRefreshTokens)
        .where(and(eq(oauthRefreshTokens.tokenHash, hash), inSpace(oauthRefreshTokens, space)))
        .for("update")
        .limit(1);

      if (!row) return revokeAccessToken(tx, hash, client_id, space);
      if (!safeStringEqual(row.clientId, client_id)) return null;

      await tx
        .update(oauthRefreshTokens)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(oauthRefreshTokens.familyId, row.familyId),
            isNull(oauthRefreshTokens.revokedAt)
          )
        );

      // Revoking the grant must also kill any live access tokens for this
      // client — otherwise an already-issued bearer keeps working for up to its
      // full TTL after the client was revoked. Only in the space of the
      // token that was presented: the same client's tokens in another space
      // are another grant and stay live.
      await revokeAccessTokensForClient(tx, row.userId, row.clientId, row.organizationId);
      return { userId: row.userId, clientId: row.clientId, familyId: row.familyId };
    });

    if (revoked) {
      // Only once the revoke is committed. The user's open download links go
      // with a grant (SCRUM-420): a link is not tied to the credential that
      // made it.
      if (revoked.familyId !== null) {
        dropLinksForUser(revoked.userId);
        dropHeldCallsForUser(revoked.userId);
        opts?.onRevoked?.(revoked.userId);
      }
      const ph = getPosthog();
      if (ph) {
        const email = await resolveUserEmail(db, revoked.userId);
        ph.capture({
          distinctId: revoked.userId,
          event: EVENTS.OAUTH_TOKEN_REVOKED,
          properties: {
            clientId: revoked.clientId,
            familyId: revoked.familyId,
            ...identityProps(email),
          },
        });
      }
    }

    res.status(200).send();
  });

  return router;
}
