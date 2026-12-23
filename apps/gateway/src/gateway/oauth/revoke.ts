import { dropLinksForUser } from "../file-download";
import { Router } from "express";
import { and, eq, isNull } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { oauthRefreshTokens } from "@datatorag-mcp/db";
import { hashToken } from "@datatorag-mcp/auth";
import { getPosthog } from "../../lib/posthog-server";
import { EVENTS } from "../../lib/analytics";
import { resolveUserEmail, identityProps } from "../user-email";
import { inSpace, PERSONAL_SPACE, type Space } from "../access/space";
import { revokeAccessTokensForClient } from "./grants";

/**
 * RFC 7009 — OAuth 2.0 Token Revocation
 * Always returns 200 to avoid leaking token validity.
 *
 * `onRevoked` fires (after the transaction commits) with the userId whose
 * grant was revoked — server.ts uses it to tear down the user's live MCP
 * sessions/SSE streams (SEC-8), which DB-side revocation alone can't reach.
 *
 * The endpoint serves one space, the personal one unless `space` names
 * another. A refresh token of any other space is unknown to it: the lookup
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

    if (!token || !client_id) {
      // RFC: still 200, do not leak info to malformed callers.
      res.status(200).send();
      return;
    }

    const hash = hashToken(token);
    let revokedUserId: string | null = null;

    await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(oauthRefreshTokens)
        .where(and(eq(oauthRefreshTokens.tokenHash, hash), inSpace(oauthRefreshTokens, space)))
        .for("update")
        .limit(1);

      if (!row || row.clientId !== client_id) return;
      revokedUserId = row.userId;
      // A revoked grant takes the user's open download links with it
      // (SCRUM-420): a link is not tied to the credential that made it.
      dropLinksForUser(row.userId);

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

      const ph = getPosthog();
      if (ph) {
        const email = await resolveUserEmail(db, row.userId);
        ph.capture({
          distinctId: row.userId,
          event: EVENTS.OAUTH_TOKEN_REVOKED,
          properties: {
            clientId: row.clientId,
            familyId: row.familyId,
            ...identityProps(email),
          },
        });
      }
    });

    if (revokedUserId) opts?.onRevoked?.(revokedUserId);

    res.status(200).send();
  });

  return router;
}
