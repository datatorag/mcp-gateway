import { and, eq, isNull } from "drizzle-orm";
import { connectedAccounts, serviceConnections } from "@datatorag-mcp/db";

/**
 * A user's connections in the personal space: the rows of theirs whose
 * `organization_id` is null. Every read, update, and delete of
 * `connected_accounts` or `service_connections` by user goes through one of
 * these two conditions, so plain `/mcp` never reads, moves, or removes a
 * connection made in another space. Writes leave the column unset, which is
 * the personal space.
 *
 * The one read that must NOT be narrowed is "does someone else still hold
 * this provider account" before an upstream revoke (`heldByAnotherUser`):
 * it counts every space.
 */
export function personalAccountsOf(userId: string) {
  return and(eq(connectedAccounts.userId, userId), isNull(connectedAccounts.organizationId))!;
}

/** `personalAccountsOf` for `service_connections`. */
export function personalConnectionsOf(userId: string) {
  return and(eq(serviceConnections.userId, userId), isNull(serviceConnections.organizationId))!;
}
