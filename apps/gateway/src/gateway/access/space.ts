import { and, asc, eq, isNull, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { connectedAccounts, serviceConnections } from "@datatorag-mcp/db";

/** A space, as a row's `organization_id` holds it: an organization's id, or
 * null for the personal space. */
export type Space = string | null;

/** The personal space: the rows whose `organization_id` is null, which is
 * every row written without naming an organization. */
export const PERSONAL_SPACE: Space = null;

/**
 * The condition that a row of `table` is in `space`. The one place a space
 * becomes SQL: the personal space is `organization_id IS NULL`, an
 * organization's is equality with its id, so a row of one space never
 * matches a read, an update, or a delete made in another.
 */
export function inSpace(table: { organizationId: AnyPgColumn }, space: Space): SQL {
  return space === null ? isNull(table.organizationId) : eq(table.organizationId, space);
}

/** `inSpace` for a row already fetched. Keep the two in lockstep: they are
 * the same rule in SQL and in JS. Only an exact null is the personal space.
 * A row read without its organization is in no space, so a query that leaves
 * the column out has every row refused instead of every row let through. */
export function rowInSpace(row: { organizationId: string | null }, space: Space): boolean {
  return row.organizationId === space;
}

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
  return and(eq(connectedAccounts.userId, userId), inSpace(connectedAccounts, PERSONAL_SPACE))!;
}

/** `personalAccountsOf` for `service_connections`. */
export function personalConnectionsOf(userId: string) {
  return and(eq(serviceConnections.userId, userId), inSpace(serviceConnections, PERSONAL_SPACE))!;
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
