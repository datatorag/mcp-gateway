import { eq } from "drizzle-orm";
import { serviceConnections, type Database } from "@datatorag-mcp/db";
import { openToken, type SealContext } from "../gateway/token-crypto";

/**
 * A service_connections row's tokens as a test reads them: each sealed value
 * opened under the row's own binding, and the expiry.
 */
export async function storedTokens(
  db: Database,
  where: { id: string } | { userId: string }
): Promise<{ access: string | null; refresh: string | null; expires: Date | null }> {
  const [row] = await db
    .select({
      id: serviceConnections.id,
      userId: serviceConnections.userId,
      accessTokenSealed: serviceConnections.accessTokenSealed,
      refreshTokenSealed: serviceConnections.refreshTokenSealed,
      expires: serviceConnections.tokenExpiresAt,
    })
    .from(serviceConnections)
    .where("id" in where ? eq(serviceConnections.id, where.id) : eq(serviceConnections.userId, where.userId));
  if (!row) throw new Error("storedTokens: no service_connections row");

  const at = (column: SealContext["column"]): SealContext => ({
    table: "service_connections",
    column,
    userId: row.userId,
    rowId: row.id,
  });
  return {
    access: row.accessTokenSealed ? openToken(row.accessTokenSealed, at("access_token")) : null,
    refresh: row.refreshTokenSealed ? openToken(row.refreshTokenSealed, at("refresh_token")) : null,
    expires: row.expires,
  };
}
