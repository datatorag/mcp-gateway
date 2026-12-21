import { and, asc, eq, isNull } from "drizzle-orm";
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

/**
 * Connect order, the one order a login's accounts are read in: the time the
 * account was first connected, ascending, then the row id, so two accounts
 * connected at the same instant still have one order. `created_at` is set
 * when the row is inserted and nothing moves it: a reconnect keeps the row.
 *
 * Every read of accounts whose order reaches a client, or that takes one
 * row, spreads this into its `orderBy`. Without it the order is whatever
 * plan the database picks, which differs between logins and can change for
 * one login after a reconnect, a vacuum, or a new index.
 */
export const accountsInConnectOrder = [asc(connectedAccounts.createdAt), asc(connectedAccounts.id)] as const;

/** `accountsInConnectOrder` for `service_connections` read on their own:
 * the connections that have no account row. */
export const connectionsInConnectOrder = [asc(serviceConnections.connectedAt), asc(serviceConnections.id)] as const;
