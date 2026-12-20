import { and, inArray } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { connectedAccounts, serviceConnections } from "@datatorag-mcp/db";
import { personalAccountsOf, personalConnectionsOf } from "./access/space";

/**
 * Which services (connector ids) this user has connected.
 *
 * The connected set comes from connectedAccounts.connectorType PRIMARILY,
 * falling back to un-migrated serviceConnections ONLY when the
 * connectedAccounts set is empty. One definition, read by the tool-visibility
 * policy (user-tools.ts) and by the skills catalogue's connection-aware
 * answers (SCRUM-224), so "does this user have what this needs" cannot be
 * answered two ways.
 */
export async function listConnectedServiceIds(
  db: Database,
  userId: string
): Promise<Set<string>> {
  const accountRows = await db
    .selectDistinct({ connectorType: connectedAccounts.connectorType })
    .from(connectedAccounts)
    .where(personalAccountsOf(userId));
  const connected = new Set<string>();
  for (const row of accountRows) connected.add(row.connectorType);
  if (connected.size === 0) {
    const legacyRows = await db
      .selectDistinct({ service: serviceConnections.service })
      .from(serviceConnections)
      .where(personalConnectionsOf(userId));
    for (const row of legacyRows) connected.add(row.service);
  }
  return connected;
}

/**
 * Which of `serviceIds` this user holds a token for, as token resolution
 * finds one (`resolveServiceToken`): a `connected_accounts` row for the
 * service, or a `service_connections` row for it, checked per service, not
 * only when the user has no `connected_accounts` rows at all. One query, and
 * none when `serviceIds` is empty. The access view reads it for the
 * restricted connectors only.
 */
export async function listHeldServiceIds(
  db: Database,
  userId: string,
  serviceIds: readonly string[]
): Promise<Set<string>> {
  if (serviceIds.length === 0) return new Set();
  const rows = await db
    .selectDistinct({ service: connectedAccounts.connectorType })
    .from(connectedAccounts)
    .where(and(personalAccountsOf(userId), inArray(connectedAccounts.connectorType, [...serviceIds])))
    .union(
      db
        .selectDistinct({ service: serviceConnections.service })
        .from(serviceConnections)
        .where(and(personalConnectionsOf(userId), inArray(serviceConnections.service, [...serviceIds])))
    );
  return new Set(rows.map((r) => r.service));
}
