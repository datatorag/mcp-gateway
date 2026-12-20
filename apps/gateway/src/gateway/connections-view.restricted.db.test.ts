/**
 * The connections a user is shown, and the ones they can still remove, on a
 * real Postgres. A restricted service's account (Slack is for staff) is not
 * named to a user who is not entitled to it: GET /api/connections (whose
 * body is `loadConnectionsView`) leaves it out, account row and legacy row
 * alike. Staff see it. Removing it still works for the holder: the DELETE
 * route's two paths, `disconnectAccount` by id and `disconnectService` by
 * service, delete the rows and their stored tokens with no role read.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { connectedAccounts, serviceConnections, users, type Database } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../test-utils/db";
import { seedConnection } from "../test-utils/seed-connection";
import { sealedColumns } from "./token-crypto";

vi.mock("../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
const revokeUpstream = vi.fn(async () => true);
vi.mock("./service-token", async (orig) => ({
  ...(await orig<typeof import("./service-token")>()),
  revokeUpstream: (...a: unknown[]) => revokeUpstream(...(a as [])),
}));

const { loadConnectionsView } = await import("./connections-view");
const { disconnectAccount, disconnectService } = await import("./connected-accounts");

const services = (v: Awaited<ReturnType<typeof loadConnectionsView>>) => ({
  accounts: v.accounts.map((a) => a.connectorType).sort(),
  legacy: v.connections.map((c) => c.service).sort(),
});

describe.skipIf(!isDockerAvailable())("a restricted service's connections", () => {
  let db: Database;

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  async function holder(staff: boolean) {
    const userId = await insertTestUser(db);
    if (staff) await db.update(users).set({ role: "admin" }).where(eq(users.id, userId));
    await seedConnection(db, { userId, service: "google-workspace", email: `g-${userId}@example.com` });
    const slack = await seedConnection(db, { userId, service: "slack", email: `s-${userId}@example.com` });
    return { userId, slack };
  }

  /** A legacy row: a service_connections row with no connected_accounts row. */
  async function legacyRow(userId: string, service: string) {
    const id = crypto.randomUUID();
    await db.insert(serviceConnections).values({
      id,
      userId,
      service,
      ...sealedColumns("service_connections", { userId, rowId: id }, { accessToken: `a-${id}`, refreshToken: null }),
    });
  }

  it("are not shown to a holder who is not staff, account rows and legacy rows alike", async () => {
    const { userId } = await holder(false);
    await legacyRow(userId, "brevo");
    const view = await loadConnectionsView(db, userId);
    expect(services(view)).toEqual({ accounts: ["google-workspace"], legacy: [] });
    expect(JSON.stringify(view)).not.toContain(`s-${userId}@example.com`);
  });

  it("are shown to staff", async () => {
    const { userId } = await holder(true);
    await legacyRow(userId, "brevo");
    expect(services(await loadConnectionsView(db, userId))).toEqual({
      accounts: ["google-workspace", "slack"],
      legacy: ["brevo"],
    });
  });

  it("can still be removed by account id by a holder who is not staff, token and all", async () => {
    const { userId, slack } = await holder(false);
    await disconnectAccount(db, userId, slack.accountId, "dashboard_button");
    expect(await db.select().from(connectedAccounts).where(eq(connectedAccounts.id, slack.accountId))).toEqual([]);
    expect(await db.select().from(serviceConnections).where(eq(serviceConnections.id, slack.connectionId))).toEqual([]);
  });

  it("can still be removed by service by a holder who is not staff, token and all", async () => {
    const { userId, slack } = await holder(false);
    await disconnectService(db, userId, "slack", "service_wide");
    expect(await db.select().from(connectedAccounts).where(eq(connectedAccounts.id, slack.accountId))).toEqual([]);
    expect(await db.select().from(serviceConnections).where(eq(serviceConnections.id, slack.connectionId))).toEqual([]);
  });
});
