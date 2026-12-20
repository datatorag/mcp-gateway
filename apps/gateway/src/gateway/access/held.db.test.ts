/**
 * Holding a restricted connector means what token resolution means: a row
 * for the service in `connected_accounts` or in `service_connections`, per
 * service. Real Postgres, so the one held read is exercised as SQL: a
 * non-staff user with a Google account and a Slack row only in
 * `service_connections` holds Slack, and is refused its tools.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { serviceConnections, users, type Database } from "@datatorag-mcp/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../../test-utils/db";
import { seedConnection, seedOrganization } from "../../test-utils/seed-connection";

vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("../../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/brevo", () => ({ isInternalEmail: () => false }));
const ALLOWANCE = "held: the call reached the allowance";
vi.mock("../billing/enforce", () => ({
  checkCallAllowance: vi.fn(async () => ({ allowed: false, message: ALLOWANCE })),
}));

const { createMcpServer } = await import("../mcp-server");
const { listHeldServiceIds } = await import("../connected-services");
const { sealedColumns } = await import("../token-crypto");
const { RESTRICTED_CONNECTOR_IDS } = await import("./restricted-tools");

const SLACK_TOOL = "slack-mcp__slack_channels_list";
const poolStub = { acquire: async () => undefined, release: () => undefined } as unknown as import("../pool").ConnectionPool;

/** A `service_connections` row with no `connected_accounts` row: the legacy
 * shape token resolution still finds. */
async function seedLegacyRow(db: Database, userId: string, service: string, organizationId: string | null = null) {
  const id = randomUUID();
  await db.insert(serviceConnections).values({
    id,
    userId,
    service,
    ...sealedColumns("service_connections", { userId, rowId: id }, { accessToken: `access-${id}`, refreshToken: `refresh-${id}` }),
    organizationId,
  });
}

async function callAs(db: Database, userId: string, name: string) {
  const server = createMcpServer(userId, db, poolStub, { baseUrl: "https://gw.example.test" });
  const client = new Client({ name: "held-test", version: "0.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  const result = await client.callTool({ name, arguments: {} });
  await client.close();
  return result;
}

describe.skipIf(!isDockerAvailable())("holding a restricted connector", () => {
  let db: Database;
  let mixed: string;
  let staffMixed: string;
  let publicOnly: string;
  let elsewhere: string;

  beforeAll(async () => {
    db = await getTestDb();
    mixed = await insertTestUser(db);
    await seedConnection(db, { userId: mixed, service: "google-workspace", email: "g@example.com" });
    await seedLegacyRow(db, mixed, "slack");

    staffMixed = await insertTestUser(db);
    await db.update(users).set({ role: "admin" }).where(eq(users.id, staffMixed));
    await seedConnection(db, { userId: staffMixed, service: "google-workspace", email: "s@example.com" });
    await seedLegacyRow(db, staffMixed, "slack");

    publicOnly = await insertTestUser(db);
    await seedConnection(db, { userId: publicOnly, service: "google-workspace", email: "p@example.com" });

    elsewhere = await insertTestUser(db);
    const org = await seedOrganization(db);
    await seedConnection(db, { userId: elsewhere, service: "slack", email: "e@example.com", organizationId: org });
    await seedLegacyRow(db, elsewhere, "brevo", org);
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  it("finds a legacy row per service, beside another service's connected account", async () => {
    expect([...(await listHeldServiceIds(db, mixed, RESTRICTED_CONNECTOR_IDS))]).toEqual(["slack"]);
  });

  it("finds nothing for a user who holds only public connectors, or only rows outside the personal space", async () => {
    expect([...(await listHeldServiceIds(db, publicOnly, RESTRICTED_CONNECTOR_IDS))]).toEqual([]);
    expect([...(await listHeldServiceIds(db, elsewhere, RESTRICTED_CONNECTOR_IDS))]).toEqual([]);
  });

  it("refuses a non-staff user whose Slack row is only in service_connections, with the unknown-tool answer", async () => {
    expect(await callAs(db, mixed, SLACK_TOOL)).toEqual({
      content: [{ type: "text", text: `Unknown tool: "${SLACK_TOOL}"` }],
      isError: true,
    });
  });

  it("lets staff with the same rows past the gate", async () => {
    const result = (await callAs(db, staffMixed, SLACK_TOOL)) as { content: { text: string }[] };
    expect(result.content[0].text).toBe(ALLOWANCE);
  });

  it("lets a user who holds no Slack row past the gate, to the not-connected path", async () => {
    const result = (await callAs(db, publicOnly, SLACK_TOOL)) as { content: { text: string }[] };
    expect(result.content[0].text).toBe(ALLOWANCE);
  });
});
