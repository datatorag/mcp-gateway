import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  accessRules,
  connectedAccounts,
  mcpServers,
  organizationMembers,
  organizations,
  serviceConnections,
  tools,
  type Database,
} from "@datatorag-mcp/db";
import { resolveServiceToken } from "../gateway/service-token";
import { CONNECTOR_REGISTRY } from "../gateway/connectors/registry";
import { REGISTRY_CLASSIFICATION } from "../gateway/playground/registry-snapshot";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "./db";
import { connectedUser, seedOrganization, storedRefreshState } from "./seed";
import { seedRegistry } from "./seed-registry";

describe.skipIf(!isDockerAvailable())("the seeding kit", () => {
  let db: Database;
  beforeAll(async () => {
    db = await getTestDb();
  });
  afterAll(async () => {
    await stopTestDb();
  });

  describe("connectedUser", () => {
    it("makes a user whose account the gateway resolves a token for", async () => {
      const { userId, accessToken, email } = await connectedUser(db, "google-workspace");
      expect(await resolveServiceToken(db, userId, "google-workspace")).toMatchObject({
        token: accessToken,
        accountEmail: email,
      });
    });

    it("stores the tokens, expiry, and account fields it is given", async () => {
      const expiresAt = new Date("2030-01-01T00:00:00Z");
      const { connId, accountId, ...made } = await connectedUser(db, "notion", {
        accessToken: "access-1",
        refreshToken: "refresh-1",
        email: "owner@example.com",
        externalAccountId: "workspace-1",
        label: "Example Co",
        expiresAt,
      });
      expect(made).toMatchObject({ email: "owner@example.com", accessToken: "access-1", refreshToken: "refresh-1" });
      expect(await storedRefreshState(db, connId)).toEqual({
        access: "access-1",
        refresh: "refresh-1",
        expires: expiresAt,
        lastRefreshAt: null,
        lastRefreshError: null,
        permanentFailures: 0,
      });
      const [account] = await db.select().from(connectedAccounts).where(eq(connectedAccounts.id, accountId));
      expect(account).toMatchObject({
        serviceConnectionId: connId,
        accountEmail: "owner@example.com",
        externalAccountId: "workspace-1",
        label: "Example Co",
        isDefault: true,
        organizationId: null,
      });
    });

    it("adds an account to a user who is already there, in an organization when told to", async () => {
      const { userId } = await connectedUser(db, "atlassian");
      const organizationId = await seedOrganization(db, { members: [{ userId }] });
      const second = await connectedUser(db, "atlassian", { userId, organizationId });
      expect(second.userId).toBe(userId);
      const rows = await db
        .select({ id: serviceConnections.id, organizationId: serviceConnections.organizationId })
        .from(serviceConnections)
        .where(eq(serviceConnections.userId, userId));
      expect(rows).toHaveLength(2);
      expect(rows).toContainEqual({ id: second.connId, organizationId });
    });
  });

  it("storedRefreshState reads the record of a failed refresh", async () => {
    const { connId } = await connectedUser(db, "slack");
    const lastRefreshAt = new Date("2026-01-02T03:04:05Z");
    await db
      .update(serviceConnections)
      .set({ lastRefreshAt, lastRefreshError: "invalid_grant", refreshPermanentFailures: 2 })
      .where(eq(serviceConnections.id, connId));
    expect(await storedRefreshState(db, connId)).toMatchObject({
      lastRefreshAt,
      lastRefreshError: "invalid_grant",
      permanentFailures: 2,
    });
  });

  describe("seedOrganization", () => {
    it("makes an organization with its members and rules", async () => {
      const [owner, member] = [await insertTestUser(db), await insertTestUser(db)];
      const id = await seedOrganization(db, {
        members: [{ userId: owner, role: "owner" }, { userId: member }],
        rules: [
          { targetKind: "connector", target: "notion", state: "blocked" },
          { subjectKind: "member", subjectId: member, targetKind: "tool", target: "notion-mcp__notion_search", state: "allowed" },
        ],
      });
      const members = await db
        .select({ userId: organizationMembers.userId, role: organizationMembers.role })
        .from(organizationMembers)
        .where(eq(organizationMembers.organizationId, id));
      expect(members).toHaveLength(2);
      expect(members).toEqual(
        expect.arrayContaining([
          { userId: owner, role: "owner" },
          { userId: member, role: "member" },
        ])
      );
      const rules = await db.select().from(accessRules).where(eq(accessRules.organizationId, id));
      expect(rules).toHaveLength(2);
      expect(rules).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ subjectKind: "everyone", subjectId: null, target: "notion", state: "blocked" }),
          expect.objectContaining({ subjectKind: "member", subjectId: member, targetKind: "tool", state: "allowed" }),
        ])
      );
    });

    it("makes one with neither", async () => {
      const id = await seedOrganization(db);
      expect(await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, id))).toEqual([{ id }]);
    });
  });

  it("seedRegistry makes an active server for every plugin and connector, and every tool in the snapshot", async () => {
    const ids = await seedRegistry(db);
    const servers = await db.select({ id: mcpServers.id, slug: mcpServers.slug, status: mcpServers.status }).from(mcpServers);
    expect(new Map(servers.map((s) => [s.slug, s.id]))).toEqual(ids);
    expect(new Set(servers.map((s) => s.status))).toEqual(new Set(["active"]));
    for (const { pluginSlug } of CONNECTOR_REGISTRY) expect(ids.has(pluginSlug), pluginSlug).toBe(true);

    const rows = await db.select().from(tools);
    expect(rows.map((t) => t.namespacedName).sort()).toEqual(REGISTRY_CLASSIFICATION.map(([name]) => name).sort());
    const search = rows.find((t) => t.namespacedName === "notion-mcp__notion_search");
    expect(search).toMatchObject({ mcpServerId: ids.get("notion-mcp"), name: "notion_search", enabled: true });
  });
});
