import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Router } from "express";
import type { Request, Response } from "express";
import { eq, and, gt, isNull } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import {
  oauthAuthorizationCodes,
  oauthAccessTokens,
  oauthRefreshTokens,
} from "@datatorag-mcp/db";
import { hashToken, safeStringEqual } from "@datatorag-mcp/auth";
import { getPosthog } from "../../lib/posthog-server";
import { EVENTS } from "../../lib/analytics";
import { resolveUserEmail, identityProps } from "../user-email";
import { inSpace, PERSONAL_SPACE, type Space } from "../access/space";
import { revokeAccessTokensForClient } from "./grants";
import { trackClientConnected } from "./funnel-events";

// PR3 drops ACCESS_TOKEN_TTL_MS to 60*60*1000 (1h) once refresh path is stable.
const ACCESS_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 60 * 24 * 60 * 60 * 1000;

type RefreshResult =
  | { kind: "invalid" }
  | { kind: "expired"; row: typeof oauthRefreshTokens.$inferSelect }
  | { kind: "replay"; row: typeof oauthRefreshTokens.$inferSelect }
  | {
      kind: "ok";
      row: typeof oauthRefreshTokens.$inferSelect;
      newAccessToken: string;
      newRefreshToken: string;
      newRefreshId: string;
    };

/**
 * OAuth2 Token Endpoint
 *
 * POST /oauth/token — exchange authorization code for access token,
 * or rotate a refresh token. Requires PKCE for authorization_code.
 *
 * The endpoint serves one space, the personal one unless `space` names
 * another. A code or a refresh token of any other space is unknown to it:
 * the lookup does not find the row, so the answer is the one a value nobody
 * issued gets, and nothing is locked or written.
 */
export function createTokenRouter(db: Database, opts: { salt?: string; space?: Space } = {}): Router {
  const router = Router();
  const space = opts.space ?? PERSONAL_SPACE;

  router.post("/oauth/token", async (req, res) => {
    const {
      grant_type,
      code,
      redirect_uri,
      client_id,
      code_verifier,
    } = req.body ?? {};

    if (grant_type === "refresh_token") {
      await handleRefreshGrant(db, req, res, space);
      return;
    }

    if (grant_type !== "authorization_code") {
      res.status(400).json({
        error: "unsupported_grant_type",
        error_description: "Supported grants: authorization_code, refresh_token",
      });
      return;
    }

    if (!code || !redirect_uri || !client_id || !code_verifier) {
      res.status(400).json({
        error: "invalid_request",
        error_description:
          "code, redirect_uri, client_id, and code_verifier are required",
      });
      return;
    }

    const [authCode] = await db
      .select()
      .from(oauthAuthorizationCodes)
      .where(
        and(
          // SCRUM-443 release 2: matched by hash; the raw value is no longer read.
          eq(oauthAuthorizationCodes.codeHash, hashToken(code)),
          inSpace(oauthAuthorizationCodes, space),
          isNull(oauthAuthorizationCodes.usedAt)
        )
      )
      .limit(1);

    if (!authCode) {
      res.status(400).json({
        error: "invalid_grant",
        error_description: "Invalid or already used authorization code",
      });
      return;
    }

    if (authCode.expiresAt < new Date()) {
      res.status(400).json({
        error: "invalid_grant",
        error_description: "Authorization code has expired",
      });
      return;
    }

    const clientMatches = safeStringEqual(authCode.clientId, client_id);
    const redirectMatches = safeStringEqual(authCode.redirectUri, redirect_uri);
    if (!clientMatches || !redirectMatches) {
      res.status(400).json({
        error: "invalid_grant",
        error_description: "client_id or redirect_uri mismatch",
      });
      return;
    }

    const computedChallenge = createHash("sha256")
      .update(code_verifier)
      .digest("base64url");

    if (!safeStringEqual(computedChallenge, authCode.codeChallenge ?? "")) {
      res.status(400).json({
        error: "invalid_grant",
        error_description: "PKCE code_verifier does not match code_challenge",
      });
      return;
    }

    const accessToken = randomBytes(32).toString("base64url");
    const refreshToken = randomBytes(32).toString("base64url");
    const refreshTokenHash = hashToken(refreshToken);
    const now = Date.now();
    const familyId = randomUUID();

    // Claim the code and issue its tokens in one transaction. The claim is
    // conditional, so a code spent since it was read above (a second
    // exchange, or Remove on the Connections page) is refused here, and it
    // holds the code's row until the tokens are committed, so a Remove that
    // waits on that row sees them and revokes them. Both tokens are issued
    // in the space the code was issued in: a personal code gives personal
    // tokens, and a code that names an organization gives that
    // organization's.
    const issuedTokenId = await db.transaction(async (tx) => {
      const [claim] = await tx
        .update(oauthAuthorizationCodes)
        .set({ usedAt: new Date() })
        .where(
          and(
            eq(oauthAuthorizationCodes.id, authCode.id),
            isNull(oauthAuthorizationCodes.usedAt),
            gt(oauthAuthorizationCodes.expiresAt, new Date())
          )
        )
        .returning({ id: oauthAuthorizationCodes.id });
      if (!claim) return null;

      const [issued] = await tx
        .insert(oauthAccessTokens)
        .values({
          token: accessToken,
          // SCRUM-443 release 1: the hash beside the raw value.
          tokenHash: hashToken(accessToken),
          clientId: client_id,
          userId: authCode.userId,
          organizationId: authCode.organizationId,
          scope: authCode.scope,
          expiresAt: new Date(now + ACCESS_TOKEN_TTL_MS),
        })
        .returning({ id: oauthAccessTokens.id });
      await tx.insert(oauthRefreshTokens).values({
        tokenHash: refreshTokenHash,
        clientId: client_id,
        userId: authCode.userId,
        organizationId: authCode.organizationId,
        scope: authCode.scope,
        expiresAt: new Date(now + REFRESH_TOKEN_TTL_MS),
        familyId,
      });
      return issued.id;
    });

    if (issuedTokenId === null) {
      res.status(400).json({
        error: "invalid_grant",
        error_description: "Invalid or already used authorization code",
      });
      return;
    }

    res.json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      refresh_token: refreshToken,
      scope: authCode.scope ?? "mcp:tools",
    });

    // SCRUM-518: the client is connected. After the answer and never
    // awaited, so it cannot slow or fail the exchange.
    void trackClientConnected(db, req, opts.salt ?? "", {
      userId: authCode.userId,
      clientId: client_id,
      accessTokenId: issuedTokenId,
    });
  });

  return router;
}

async function handleRefreshGrant(
  db: Database,
  req: Request,
  res: Response,
  space: Space
): Promise<void> {
  const { refresh_token, client_id } = req.body ?? {};

  if (!refresh_token || !client_id) {
    res.status(400).json({
      error: "invalid_request",
      error_description: "refresh_token and client_id are required",
    });
    return;
  }

  const hash = hashToken(refresh_token);

  try {
    const result: RefreshResult = await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(oauthRefreshTokens)
        // A refresh token of another space is not found, spent or not, so it
        // is never read as a replay of one of this space's families.
        .where(and(eq(oauthRefreshTokens.tokenHash, hash), inSpace(oauthRefreshTokens, space)))
        .for("update")
        .limit(1);

      if (!row || !safeStringEqual(row.clientId, client_id)) {
        return { kind: "invalid" };
      }
      if (row.expiresAt < new Date()) {
        return { kind: "expired", row };
      }
      if (row.revokedAt) {
        await tx
          .update(oauthRefreshTokens)
          .set({ revokedAt: new Date() })
          .where(
            and(
              eq(oauthRefreshTokens.familyId, row.familyId),
              isNull(oauthRefreshTokens.revokedAt)
            )
          );
        // A replayed (already-revoked) refresh token means the family is
        // compromised — also revoke any live access tokens for this client so a
        // stolen bearer can't outlive the family. Only in the family's own
        // space: the same client's tokens in another space are another grant.
        await revokeAccessTokensForClient(tx, row.userId, row.clientId, row.organizationId);
        return { kind: "replay", row };
      }

      const newAccessToken = randomBytes(32).toString("base64url");
      const newRefreshToken = randomBytes(32).toString("base64url");
      const now = Date.now();

      // The rotated pair stays in the space of the token it replaces, so a
      // refresh never moves a grant from one space to another.
      await tx.insert(oauthAccessTokens).values({
        token: newAccessToken,
        tokenHash: hashToken(newAccessToken),
        clientId: row.clientId,
        userId: row.userId,
        organizationId: row.organizationId,
        scope: row.scope,
        expiresAt: new Date(now + ACCESS_TOKEN_TTL_MS),
      });
      const [inserted] = await tx
        .insert(oauthRefreshTokens)
        .values({
          tokenHash: hashToken(newRefreshToken),
          clientId: row.clientId,
          userId: row.userId,
          organizationId: row.organizationId,
          scope: row.scope,
          expiresAt: new Date(now + REFRESH_TOKEN_TTL_MS),
          familyId: row.familyId,
        })
        .returning({ id: oauthRefreshTokens.id });
      await tx
        .update(oauthRefreshTokens)
        .set({ revokedAt: new Date(), replacedByTokenId: inserted.id })
        .where(eq(oauthRefreshTokens.id, row.id));

      return {
        kind: "ok",
        row,
        newAccessToken,
        newRefreshToken,
        newRefreshId: inserted.id,
      };
    });

    const ph = getPosthog();
    const userEmail =
      ph && result.kind !== "invalid"
        ? await resolveUserEmail(db, result.row.userId)
        : null;

    switch (result.kind) {
      case "invalid":
        res.status(400).json({
          error: "invalid_grant",
          error_description: "Unknown or mismatched refresh token",
        });
        return;
      case "expired":
        ph?.capture({
          distinctId: result.row.userId,
          event: EVENTS.OAUTH_REFRESH_EXPIRED,
          properties: {
            clientId: result.row.clientId,
            ...identityProps(userEmail),
          },
        });
        res.status(400).json({
          error: "invalid_grant",
          error_description: "Refresh token expired",
        });
        return;
      case "replay":
        ph?.capture({
          distinctId: result.row.userId,
          event: EVENTS.OAUTH_REFRESH_REPLAY,
          properties: {
            clientId: result.row.clientId,
            familyId: result.row.familyId,
            ...identityProps(userEmail),
          },
        });
        res.status(400).json({
          error: "invalid_grant",
          error_description: "Refresh token revoked",
        });
        return;
      case "ok":
        ph?.capture({
          distinctId: result.row.userId,
          event: EVENTS.OAUTH_REFRESH_SUCCEEDED,
          properties: {
            clientId: result.row.clientId,
            familyId: result.row.familyId,
            newRefreshId: result.newRefreshId,
            ...identityProps(userEmail),
          },
        });
        res.json({
          access_token: result.newAccessToken,
          token_type: "Bearer",
          expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
          refresh_token: result.newRefreshToken,
          scope: result.row.scope ?? "mcp:tools",
        });
        return;
    }
  } catch (err) {
    // Surfacing the error to the client would leak DB internals — keep it generic.
    res.status(500).json({ error: "server_error" });
    throw err;
  }
}
