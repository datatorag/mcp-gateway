import { eq } from "drizzle-orm";
import {
  accessRules,
  organizationMembers,
  serviceConnections,
  type AccessRuleState,
  type AccessRuleSubjectKind,
  type AccessRuleTargetKind,
  type Database,
  type OrganizationRole,
} from "@datatorag-mcp/db";
import { sealedColumns } from "../gateway/token-crypto";
import { insertTestUser } from "./db";
import { seedConnection, seedOrganization as seedOrganizationRow } from "./seed-connection";
import { storedTokens } from "./stored-tokens";

/**
 * Rows a database-backed suite starts from, one call each. Like
 * `seedConnection`, everything here is inserted directly and not through the
 * gateway's own writers, so a suite never reads back what the code it tests
 * wrote. (The registry's rows are in ./seed-registry.ts.)
 */

/**
 * A user with one connected account. `userId` adds the account to a user who
 * is already there (a second service, or the same one in an organization);
 * `accessToken` and `refreshToken` are for a suite whose provider stand-in
 * expects particular values.
 */
export async function connectedUser(
  db: Database,
  service: string,
  opts: Partial<Omit<Parameters<typeof seedConnection>[1], "service">> & {
    accessToken?: string;
    refreshToken?: string;
  } = {}
): Promise<{
  userId: string;
  connId: string;
  accountId: string;
  email: string;
  accessToken: string;
  refreshToken: string;
}> {
  const { accessToken, refreshToken, ...row } = opts;
  const userId = row.userId ?? (await insertTestUser(db));
  const email = row.email ?? `${service}-${userId}@example.com`;
  const seeded = await seedConnection(db, { ...row, userId, service, email });
  const connId = seeded.connectionId;
  const tokens = {
    accessToken: accessToken ?? seeded.accessToken,
    refreshToken: refreshToken ?? `refresh-${connId}`,
  };
  if (accessToken || refreshToken) {
    await db
      .update(serviceConnections)
      .set(sealedColumns("service_connections", { userId, rowId: connId }, tokens))
      .where(eq(serviceConnections.id, connId));
  }
  return { userId, connId, accountId: seeded.accountId, email, ...tokens };
}

/** What a refresh leaves on a connection: the pair it now holds, opened, its
 * expiry, and the record of failures. */
export async function storedRefreshState(db: Database, connId: string) {
  const [record] = await db
    .select({
      lastRefreshAt: serviceConnections.lastRefreshAt,
      lastRefreshError: serviceConnections.lastRefreshError,
      permanentFailures: serviceConnections.refreshPermanentFailures,
    })
    .from(serviceConnections)
    .where(eq(serviceConnections.id, connId));
  return { ...(await storedTokens(db, { id: connId })), ...record };
}

/** An organization with its members and access rules. Returns its id. */
export async function seedOrganization(
  db: Database,
  opts: {
    members?: Array<{ userId: string; role?: OrganizationRole }>;
    rules?: Array<{
      subjectKind?: AccessRuleSubjectKind;
      subjectId?: string;
      targetKind: AccessRuleTargetKind;
      target: string;
      state: AccessRuleState;
    }>;
  } = {}
): Promise<string> {
  const organizationId = await seedOrganizationRow(db);
  const { members = [], rules = [] } = opts;
  if (members.length > 0) {
    await db
      .insert(organizationMembers)
      .values(members.map(({ userId, role = "member" }) => ({ organizationId, userId, role })));
  }
  if (rules.length > 0) {
    await db
      .insert(accessRules)
      .values(rules.map(({ subjectKind = "everyone", ...rule }) => ({ organizationId, subjectKind, ...rule })));
  }
  return organizationId;
}
