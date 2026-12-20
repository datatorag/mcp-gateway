import { and, eq, isNull } from "drizzle-orm";
import { connectedAccounts, serviceConnections } from "@datatorag-mcp/db";

/**
 * A user's connections in the personal space: the rows of theirs whose
 * `organization_id` is null. Every read, update, and delete of
 * `connected_accounts` or `service_connections` by user goes through one of
 * these two conditions, so plain `/mcp` never reads, moves, or removes a
 * row whose `organization_id` is set. Writes leave the column unset, which
 * keeps the row in the personal space.
 *
 * The one read that must NOT be narrowed is the check before an upstream
 * revoke (`heldByAnotherUser`): it counts every row of the provider account
 * except the caller's own personal-space rows.
 */
export function personalAccountsOf(userId: string) {
  return and(eq(connectedAccounts.userId, userId), isNull(connectedAccounts.organizationId))!;
}

/** `personalAccountsOf` for `service_connections`. */
export function personalConnectionsOf(userId: string) {
  return and(eq(serviceConnections.userId, userId), isNull(serviceConnections.organizationId))!;
}
