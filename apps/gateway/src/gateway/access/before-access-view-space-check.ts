/**
 * The zero-diff command's check on a user's connection rows outside the
 * personal space. It is there because of the one exception in
 * `before-access-view.ts`: since both sides of the comparison read the
 * personal space only, a personal row that is wrongly given an organization
 * is read by neither, and its user is listed less while the two listings
 * still agree. The comparison does not see that, so every row outside the
 * personal space has to be explained here, by facts the comparison does not
 * use. A row is explained when all three hold:
 *
 * - its user is a member of the row's own organization
 *   (`organization_members`, matched on that organization and that user);
 * - the row is not older than the organization: `connected_accounts.created_at`
 *   or `service_connections.connected_at` is not before
 *   `organizations.created_at`;
 * - the row is not older than that membership: the same date is not before
 *   `organization_members.created_at`. A row that was there before its user
 *   joined was not made in the organization.
 *
 * A row that fails any of them is unexplained, and one unexplained row fails
 * the run. The dates are compared in the database, at the precision they are
 * stored with. A row counts as personal only when its organization reads as
 * null, and as explained only when the database answers exactly `true`:
 * anything else a driver hands back counts as outside and unexplained.
 *
 * What a PASS does not show.
 *
 * The principle: the command compares today's code with the before rules on
 * one snapshot of the data, for what the command itself builds. It does not
 * see a change to data that both sides read alike, and it does not see code
 * that the command does not run or that both sides share. This check adds
 * one thing to that, for connection rows outside the personal space, and
 * what it adds goes only as far as the memberships and dates it reads, taken
 * as written. By name:
 *
 * 1. a member's own personal row, made after they joined, wrongly given
 *    their organization: membership and both dates explain it exactly as
 *    they explain a connection made there;
 * 2. dates written by the change that stamps the rows: an organization or a
 *    membership backdated by the backfill that creates it, or a row's own
 *    date rewritten (rows re-dated, or deleted and inserted again in the
 *    organization, beside an honestly dated organization and membership);
 * 3. rows that are no longer there under their user (deleted, or moved to
 *    another user), including rows removed by deleting an organization. A
 *    FAIL here is therefore not cleared by deleting the organization: that
 *    deletes the rows the FAIL was about;
 * 4. every other change to data that both sides read alike: a server row
 *    stopped, tool rows disabled, a row's connector type rewritten, a staff
 *    role removed. This check reads the organization of connection rows and
 *    nothing else;
 * 5. which account a call runs as, and today's code reading an organization
 *    row beside a personal row for the same service: tool names only are
 *    compared;
 * 6. code that both sides share or that the command does not run: the MCP
 *    server's own filter of a session's built-ins (the command builds both
 *    sides' entries with the before rules' `sessionEntries`), and the
 *    helpers both sides call, such as which plugin is superseded and which
 *    services are launched. What holds those is the captured-answers parity
 *    test (`parity-captured.test.ts`), which is a test and can be
 *    recaptured, not the release check;
 * 7. a built-in whose availability check answers false in the command's
 *    process, for any reason, missing configuration being one: it is built
 *    on neither side;
 * 8. gws_run, when the command's process is not given the allowlist
 *    (`GWS_RUN_ALLOWED_ACCOUNTS`): nobody is then on it on either side, a
 *    broken reading of it compares equal, and nothing marks the run
 *    INCOMPLETE. The release passes the variable only when the gateway's
 *    env file sets it, so what the run says of gws_run depends on that;
 * 9. a deliberate edit of the written-out public built-in lists (both copies
 *    of the eleven, or a name taken off the later public list) together
 *    with a recapture of the captured answers: held by review, not by this
 *    check.
 *
 * Like the rules it sits beside, it is written out and takes nothing from
 * the code under comparison: it imports the tables and the query builder
 * only (`before-access-view-space-check.test.ts` holds it to that). Do not
 * edit it to follow a change in the product.
 */

import { and, eq, sql } from "drizzle-orm";
import { connectedAccounts, organizationMembers, organizations, serviceConnections, type Database } from "@datatorag-mcp/db";

/** One user's connection rows, both tables together. */
export type ConnectionRowsBySpace = {
  /** Rows in the personal space: no organization. */
  personal: number;
  /** Rows outside it: an organization's. */
  outside: number;
  /** Of `outside`, the rows that are not explained. */
  unexplained: number;
};

/** One row as read: its organization, and whether the database called it
 * explained. Typed as unknown on purpose: what arrives is whatever the
 * driver hands back. */
export type ReadRow = { organizationId: unknown; explained: unknown };

/** Counts rows by space, failing closed: personal only for an organization
 * that is exactly null, explained only for exactly `true`. A driver that
 * handed back the text of a boolean would otherwise make every row read as
 * explained. */
export function countBySpace(rows: readonly ReadRow[], into: ConnectionRowsBySpace = { personal: 0, outside: 0, unexplained: 0 }): ConnectionRowsBySpace {
  for (const row of rows) {
    if (row.organizationId === null) into.personal += 1;
    else {
      into.outside += 1;
      if (row.explained !== true) into.unexplained += 1;
    }
  }
  return into;
}

export async function connectionRowsBySpace(db: Database, userId: string): Promise<ConnectionRowsBySpace> {
  const accounts = await db
    .select({
      organizationId: connectedAccounts.organizationId,
      explained: sql<boolean>`COALESCE(${connectedAccounts.createdAt} >= ${organizations.createdAt} AND ${connectedAccounts.createdAt} >= ${organizationMembers.createdAt}, false)`,
    })
    .from(connectedAccounts)
    .leftJoin(organizations, eq(organizations.id, connectedAccounts.organizationId))
    .leftJoin(
      organizationMembers,
      and(eq(organizationMembers.organizationId, connectedAccounts.organizationId), eq(organizationMembers.userId, connectedAccounts.userId))
    )
    .where(eq(connectedAccounts.userId, userId));
  const connections = await db
    .select({
      organizationId: serviceConnections.organizationId,
      explained: sql<boolean>`COALESCE(${serviceConnections.connectedAt} >= ${organizations.createdAt} AND ${serviceConnections.connectedAt} >= ${organizationMembers.createdAt}, false)`,
    })
    .from(serviceConnections)
    .leftJoin(organizations, eq(organizations.id, serviceConnections.organizationId))
    .leftJoin(
      organizationMembers,
      and(eq(organizationMembers.organizationId, serviceConnections.organizationId), eq(organizationMembers.userId, serviceConnections.userId))
    )
    .where(eq(serviceConnections.userId, userId));
  return countBySpace(connections, countBySpace(accounts));
}
