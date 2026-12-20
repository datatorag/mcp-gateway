/**
 * The personal space on a real Postgres: every read, update, and delete of a
 * user's connections at plain `/mcp` sees only rows whose organization_id is
 * null, and a row planted with organization_id set is never read, moved, or
 * removed from there. The one exception is the check before an upstream
 * revoke, which counts every row of the account except the caller's own
 * personal-space rows, so a disconnect never revokes a grant that a row
 * outside the personal space still uses.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { connectedAccounts, mcpSessionStarts, serviceConnections, type Database } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../../test-utils/db";
import { seedConnection, seedOrganization } from "../../test-utils/seed-connection";

vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
const revokeUpstream = vi.fn(async () => true);
vi.mock("../service-token", async (orig) => ({
  ...(await orig<typeof import("../service-token")>()),
  revokeUpstream: (...a: unknown[]) => revokeUpstream(...(a as [])),
  attemptAtlassianRevokeUpstream: vi.fn(async () => "no_token"),
}));

const { listConnectedServiceIds } = await import("../connected-services");
const { recordSessionStart } = await import("../session-starts");
const { countServiceAccounts, resolveServiceToken } = await import("../service-token");
const {
  accountsGrantingScope,
  disconnectAccount,
  disconnectService,
  heldByAnotherUser,
  listConnectedAccounts,
  setDefaultAccount,
  upsertServiceAccount,
} = await import("../connected-accounts");

const dockerAvailable = isDockerAvailable();
const SLACK = "slack";
const NOTION = "notion";

describe.skipIf(!dockerAvailable)("the personal space reads only its own connections", () => {
  let db: Database;
  let orgId: string;

  beforeAll(async () => {
    db = await getTestDb();
    orgId = await seedOrganization(db);
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  /** A user whose only connection of `service` has organization_id set. */
  async function userWithOnlyOrgRow(service = SLACK, scopes: string | null = null) {
    const userId = await insertTestUser(db);
    const org = await seedConnection(db, {
      userId,
      service,
      email: `org-${userId}@example.com`,
      organizationId: orgId,
      scopes,
    });
    return { userId, org };
  }

  it("lists no connected service, and no account, for a row outside the personal space", async () => {
    const { userId } = await userWithOnlyOrgRow();
    expect([...(await listConnectedServiceIds(db, userId))]).toEqual([]);
    expect(await listConnectedAccounts(db, userId)).toEqual([]);
    expect(await countServiceAccounts(db, userId, SLACK)).toBe(0);
  });

  it("never falls back to a legacy connection outside the personal space", async () => {
    const userId = await insertTestUser(db);
    const { connectionId } = await seedConnection(db, {
      userId,
      service: SLACK,
      email: `legacy-${userId}@example.com`,
      organizationId: orgId,
    });
    // A legacy row is a service_connections row with no account pointing at it.
    await db.delete(connectedAccounts).where(eq(connectedAccounts.serviceConnectionId, connectionId));
    expect([...(await listConnectedServiceIds(db, userId))]).toEqual([]);
    expect(await resolveServiceToken(db, userId, SLACK)).toBeNull();
  });

  it("resolves neither the default nor a named account outside the personal space", async () => {
    const { userId, org } = await userWithOnlyOrgRow();
    expect(await resolveServiceToken(db, userId, SLACK)).toBeNull();
    expect(await resolveServiceToken(db, userId, SLACK, `org-${userId}@example.com`)).toBeNull();
    const personal = await seedConnection(db, { userId, service: SLACK, email: `me-${userId}@example.com` });
    const resolved = await resolveServiceToken(db, userId, SLACK);
    expect(resolved && "token" in resolved ? resolved.token : null).toBe(personal.accessToken);
    expect(org.accessToken).not.toBe(personal.accessToken);
  });

  it("offers no account outside the personal space as one that grants a scope", async () => {
    const { userId } = await userWithOnlyOrgRow(NOTION, "granted");
    expect(await accountsGrantingScope(db, userId, NOTION, "any-scope")).toEqual([]);
  });

  it("makes a first personal connection the default whatever rows outside the personal space hold", async () => {
    const { userId } = await userWithOnlyOrgRow();
    await upsertServiceAccount(db, userId, SLACK, `me-${userId}@example.com`, { access_token: "a" }, null, null);
    const rows = await listConnectedAccounts(db, userId);
    expect(rows).toHaveLength(1);
    expect(rows[0].isDefault).toBe(true);
    const [written] = await db
      .select({ org: connectedAccounts.organizationId })
      .from(connectedAccounts)
      .where(eq(connectedAccounts.id, rows[0].id));
    expect(written.org).toBeNull();
  });

  it("moves the personal default without touching a default outside the personal space", async () => {
    const { userId, org } = await userWithOnlyOrgRow();
    await seedConnection(db, { userId, service: SLACK, email: `a-${userId}@example.com`, isDefault: true });
    const b = await seedConnection(db, { userId, service: SLACK, email: `b-${userId}@example.com`, isDefault: false });
    await setDefaultAccount(db, userId, SLACK, b.accountId);
    const [orgRow] = await db
      .select({ isDefault: connectedAccounts.isDefault })
      .from(connectedAccounts)
      .where(eq(connectedAccounts.id, org.accountId));
    expect(orgRow.isDefault).toBe(true);
    expect((await listConnectedAccounts(db, userId)).filter((a) => a.isDefault).map((a) => a.id)).toEqual([b.accountId]);
  });

  it("disconnects only the personal space's rows", async () => {
    const { userId, org } = await userWithOnlyOrgRow();
    await seedConnection(db, { userId, service: SLACK, email: `me-${userId}@example.com` });
    expect((await disconnectService(db, userId, SLACK, "dashboard_button")).disconnected).toBe(1);
    expect(await disconnectAccount(db, userId, org.accountId, "dashboard_button")).toEqual({});
    const left = await db
      .select({ id: serviceConnections.id })
      .from(serviceConnections)
      .where(eq(serviceConnections.userId, userId));
    expect(left.map((r) => r.id)).toEqual([org.connectionId]);
  });

  it("counts another user's row, inside or outside the personal space, before revoking upstream", async () => {
    const holder = await insertTestUser(db);
    const me = await insertTestUser(db);
    const shared = `shared-${me}@example.com`;
    await seedConnection(db, { userId: holder, service: SLACK, email: shared, organizationId: orgId });
    await seedConnection(db, { userId: me, service: SLACK, email: shared });
    expect(await heldByAnotherUser(db, me, SLACK, shared, null)).toBe(true);
    revokeUpstream.mockClear();
    const result = await disconnectService(db, me, SLACK, "dashboard_button");
    expect(result.note).toBeDefined();
    expect(revokeUpstream).not.toHaveBeenCalled();
  });

  it("counts the caller's own row outside the personal space, and never only their personal rows", async () => {
    const me = await insertTestUser(db);
    const mine = `mine-${me}@example.com`;
    await seedConnection(db, { userId: me, service: SLACK, email: mine });
    expect(await heldByAnotherUser(db, me, SLACK, mine, null)).toBe(false);
    // The unique key does not include organization_id, so one login cannot
    // hold one account both inside and outside the personal space; set it
    // aside to plant that row.
    await db.execute(sql`ALTER TABLE connected_accounts DROP CONSTRAINT uq_user_connector_email_external`);
    try {
      const org = await seedConnection(db, { userId: me, service: SLACK, email: mine, organizationId: orgId, isDefault: false });
      expect(await heldByAnotherUser(db, me, SLACK, mine, null)).toBe(true);
      revokeUpstream.mockClear();
      expect((await disconnectService(db, me, SLACK, "dashboard_button")).note).toBeDefined();
      expect(revokeUpstream).not.toHaveBeenCalled();
      await db.delete(serviceConnections).where(eq(serviceConnections.id, org.connectionId));
    } finally {
      await db.execute(
        sql`ALTER TABLE connected_accounts ADD CONSTRAINT uq_user_connector_email_external UNIQUE NULLS NOT DISTINCT (user_id, connector_type, account_email, external_account_id)`
      );
    }
  });

  it("records a session start against the personal space's default accounts only", async () => {
    const { userId } = await userWithOnlyOrgRow();
    const personal = await seedConnection(db, { userId, service: NOTION, email: `me-${userId}@example.com` });
    await recordSessionStart(db, userId, "parity-client");
    const rows = await db
      .select({ account: mcpSessionStarts.connectedAccountId })
      .from(mcpSessionStarts)
      .where(eq(mcpSessionStarts.userId, userId));
    expect(rows.map((r) => r.account)).toEqual([personal.accountId]);
  });
});
