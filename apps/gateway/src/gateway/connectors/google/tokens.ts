/**
 * Google Workspace's token calls: the refresh (Google does not rotate the
 * refresh token) and the revoke on disconnect.
 */
import { eq } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { serviceConnections } from "@datatorag-mcp/db";
import { revokeGoogleToken } from "@/lib/google-revoke";
import { credentialsFor } from "../credentials";
import { refreshSucceededFields } from "../../refresh-failure";
import {
  LOCKED_TOKEN_TIMEOUT_MS,
  logRefreshError,
  refusedRefresh,
  sealedFor,
  shareRefresh,
  unansweredRefresh,
  UNEXPECTED,
  unusableRefresh,
  type ConnectionRef,
  type RefreshOutcome,
  type RevokeTokens,
} from "../../service-token";
import { GOOGLE_TOKEN_URL } from "./oauth";

/**
 * Refresh a Google access token using the stored refresh token. Callers at
 * once share one request and its outcome (`shareRefresh`); there is no row
 * lock, because the refresh token stays the same.
 */
export function refreshGoogleToken(
  db: Database,
  conn: ConnectionRef,
  refreshToken: string
): Promise<RefreshOutcome> {
  return shareRefresh(conn, () => requestGoogleToken(db, conn, refreshToken));
}

async function requestGoogleToken(
  db: Database,
  conn: ConnectionRef,
  refreshToken: string
): Promise<RefreshOutcome> {
  const { clientId, clientSecret } = credentialsFor("google-workspace");
  if (!clientId || !clientSecret) return null;

  let res: Response;
  try {
    res = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
      signal: AbortSignal.timeout(LOCKED_TOKEN_TIMEOUT_MS),
    });
  } catch (err) {
    return unansweredRefresh(err);
  }
  if (!res.ok) return refusedRefresh(res);

  try {
    const data = (await res.json()) as {
      access_token?: unknown;
      expires_in?: number;
    };
    if (typeof data.access_token !== "string") return unusableRefresh(res.status, data);

    // An expiry only for a positive number of seconds, as for every connector.
    const expiresAt =
      typeof data.expires_in === "number" && data.expires_in > 0 ? new Date(Date.now() + data.expires_in * 1000) : null;

    await db
      .update(serviceConnections)
      .set({
        ...sealedFor(conn, { accessToken: data.access_token }),
        tokenExpiresAt: expiresAt,
        updatedAt: new Date(),
        ...refreshSucceededFields(),
      })
      .where(eq(serviceConnections.id, conn.id));

    return { token: data.access_token };
  } catch (err) {
    logRefreshError("Google", err);
    return UNEXPECTED;
  }
}

/** Revoking the REFRESH token kills a Google grant including its derived
 * access tokens, so prefer it and fall back to the access token. */
export async function revokeGoogleGrant(tokens: RevokeTokens): Promise<boolean> {
  const token = tokens.refreshToken ?? tokens.accessToken;
  if (!token) return false;
  return revokeGoogleToken(token);
}
