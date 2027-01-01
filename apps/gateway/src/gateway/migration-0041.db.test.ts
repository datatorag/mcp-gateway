/**
 * The organization billing migration on a real Postgres: what its one table
 * refuses, and that it gives up within seconds, leaving nothing behind, while
 * somebody is writing to `organizations`.
 *
 * Gated on a Docker daemon the way the other db suites are.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { organizationBilling, organizations, type Database } from "@datatorag-mcp/db";
import { getTestDb, isDockerAvailable, stopTestDb } from "../test-utils/db";
import { databaseBefore, pgErrorOf, type DatabaseBefore } from "../test-utils/migration-steps";
import { seedOrganization } from "../test-utils/seed-connection";

const FOREIGN_KEY_VIOLATION = "23503";
const LOCK_NOT_AVAILABLE = "55P03";

const id = (prefix: string) => `${prefix}_${randomUUID()}`;

describe.skipIf(!isDockerAvailable())("the organization billing migration", () => {
  let db: Database;

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  describe("the table it leaves", () => {
    it("starts with a customer, no subscription, and no seats", async () => {
      const organizationId = await seedOrganization(db);
      const [row] = await db
        .insert(organizationBilling)
        .values({ organizationId, stripeCustomerId: id("cus") })
        .returning();
      expect(row).toMatchObject({ seats: 0, stripeSubscriptionId: null, status: null, endsAt: null });
    });

    it.each([
      ["fewer than no seats", "seats_not_negative", { seats: -1, stripeSubscriptionId: id("sub"), status: "active" }],
      ["seats with no subscription", "seats_need_subscription", { seats: 1, status: "active" }],
      ["seats with no status", "seats_need_subscription", { seats: 1, stripeSubscriptionId: id("sub") }],
    ] as const)("refuses %s", async (_what, check, values) => {
      const organizationId = await seedOrganization(db);
      const error = await pgErrorOf(
        db.insert(organizationBilling).values({ organizationId, stripeCustomerId: id("cus"), ...values })
      );
      expect(error.constraint_name).toBe(`organization_billing_${check}`);
    });

    it.each([
      ["a customer", "stripe_customer_id", { stripeCustomerId: id("cus") }],
      ["a subscription", "stripe_subscription_id", { stripeSubscriptionId: id("sub") }],
    ])("gives %s to one organization only", async (_what, column, shared) => {
      const row = async () => ({
        organizationId: await seedOrganization(db),
        stripeCustomerId: id("cus"),
        ...shared,
      });
      await db.insert(organizationBilling).values(await row());
      const error = await pgErrorOf(db.insert(organizationBilling).values(await row()));
      expect(error.constraint_name).toBe(`organization_billing_${column}_unique`);
    });

    it("keeps an organization that has a row from being deleted", async () => {
      const organizationId = await seedOrganization(db);
      await db.insert(organizationBilling).values({ organizationId, stripeCustomerId: id("cus") });
      const error = await pgErrorOf(db.delete(organizations).where(eq(organizations.id, organizationId)));
      expect(error.code).toBe(FOREIGN_KEY_VIOLATION);
    });
  });

  describe("applied to a database that stops at the migration before it", () => {
    let stopped: DatabaseBefore;

    beforeAll(async () => {
      stopped = await databaseBefore("0041_organization_billing");
    }, 120_000);

    afterAll(async () => {
      await stopped?.close();
    });

    const hasTable = async () => {
      const [row] = await stopped.db.execute(sql`SELECT to_regclass('public.organization_billing') IS NOT NULL AS it`);
      return row.it;
    };

    it("sets its three timeouts for its own transaction", async () => {
      expect(await stopped.timeoutsItSets()).toEqual({
        inside: { lock: "3s", statement: "30s", idle: "10s" },
        after: { lock: "0", statement: "0", idle: "0" },
      });
    });

    it("gives up while a write to organizations is open, and applies once it is gone", async () => {
      const { error, elapsed } = await stopped.applyWhileOpen("UPDATE organizations SET name = name");
      expect(error.code).toBe(LOCK_NOT_AVAILABLE);
      expect(elapsed).toBeLessThan(10_000);
      expect(await hasTable()).toBe(false);
      await stopped.applyIt();
      expect(await hasTable()).toBe(true);
    }, 60_000);
  });
});
