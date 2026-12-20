/**
 * The personal space on a real Postgres: every read, update, and delete of a
 * user's connections at plain `/mcp` sees only rows whose organization_id is
 * null, and a row planted in an organization's space is never read, moved, or
 * removed from there. The one exception is the check that another user still
 * holds a provider account before an upstream revoke, which counts every
 * space so a disconnect never revokes a grant another space uses.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { connectedAccounts, serviceConnections, type Database } from "@datatorag-mcp/db";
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

  /** A user whose only connection of `service` is in the organization's space. */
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

  it("lists no connected service, and no account, for a connection made in another space", async () => {
    const { userId } = await userWithOnlyOrgRow();
    expect([...(await listConnectedServiceIds(db, userId))]).toEqual([]);
    expect(await listConnectedAccounts(db, userId)).toEqual([]);
    expect(await countServiceAccounts(db, userId, SLACK)).toBe(0);
  });

  it("never falls back to a legacy connection made in another space", async () => {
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

  it("resolves neither the default nor a named account from another space", async () => {
    const { userId, org } = await userWithOnlyOrgRow();
    expect(await resolveServiceToken(db, userId, SLACK)).toBeNull();
    expect(await resolveServiceToken(db, userId, SLACK, `org-${userId}@example.com`)).toBeNull();
    const personal = await seedConnection(db, { userId, service: SLACK, email: `me-${userId}@example.com` });
    const resolved = await resolveServiceToken(db, userId, SLACK);
    expect(resolved && "token" in resolved ? resolved.token : null).toBe(personal.accessToken);
    expect(org.accessToken).not.toBe(personal.accessToken);
  });

  it("offers no account from another space as one that grants a scope", async () => {
    const { userId } = await userWithOnlyOrgRow(NOTION, "granted");
    expect(await accountsGrantingScope(db, userId, NOTION, "any-scope")).toEqual([]);
  });

  it("makes a first personal connection the default whatever another space holds", async () => {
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

  it("moves the personal default without touching another space's default", async () => {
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

  it("counts another user's row in any space before revoking upstream", async () => {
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
});
