/**
 * The organization invites migration on a real Postgres.
 *
 * What it adds: one table, `organization_invites`, and nothing else. The
 * first block pins its shape and what its keys refuse. The second applies
 * the migration alone to a database that stops at the one before it: its
 * three foreign keys to `users` wait for a lock that conflicts with every
 * write to `users`, so with a writer in the way it gives up within seconds
 * and leaves nothing behind, and once the writer is gone it applies.
 *
 * Gated on a Docker daemon the way the other db suites are.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { hashToken } from "@datatorag-mcp/auth";
import { organizationInvites, organizations, users, type Database } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../test-utils/db";
import { databaseBefore, pgErrorOf, type DatabaseBefore } from "../test-utils/migration-steps";
import { seedOrganization } from "../test-utils/seed-connection";

const MIGRATION_TAG = "0040_organization_invites";
const ONE_OPEN_KEY = "organization_invites_one_open_uq";

const UNIQUE_VIOLATION = "23505";
const CHECK_VIOLATION = "23514";
const LOCK_NOT_AVAILABLE = "55P03";

const dockerAvailable = isDockerAvailable();

const address = () => `someone-${randomUUID()}@example.test`;

const inviteFor = (organizationId: string, email: string) => ({
  organizationId,
  email,
  role: "member" as const,
  tokenHash: hashToken(randomUUID()),
  expiresAt: new Date(Date.now() + 60_000),
});

describe.skipIf(!dockerAvailable)("the organization invites migration", () => {
  let db: Database;

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  describe("the table it leaves", () => {
    it("has these indexes", async () => {
      const rows = await db.execute(sql`
        SELECT indexdef FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'organization_invites'
        ORDER BY indexname
      `);
      expect(rows.map((r) => r.indexdef)).toEqual([
        `CREATE UNIQUE INDEX ${ONE_OPEN_KEY} ON public.organization_invites USING btree (organization_id, email) WHERE ((accepted_at IS NULL) AND (cancelled_at IS NULL))`,
        "CREATE INDEX organization_invites_organization_created_idx ON public.organization_invites USING btree (organization_id, created_at)",
        "CREATE UNIQUE INDEX organization_invites_pkey ON public.organization_invites USING btree (id)",
        "CREATE UNIQUE INDEX organization_invites_token_hash_unique ON public.organization_invites USING btree (token_hash)",
      ]);
    });

    it("allows one open invite per organization and address", async () => {
      const first = await seedOrganization(db);
      const second = await seedOrganization(db);
      const email = address();
      await db.insert(organizationInvites).values(inviteFor(first, email));
      await db.insert(organizationInvites).values(inviteFor(second, email));
      const error = await pgErrorOf(db.insert(organizationInvites).values(inviteFor(first, email)));
      expect(error.code).toBe(UNIQUE_VIOLATION);
      expect(error.constraint_name).toBe(ONE_OPEN_KEY);
    });

    it.each(["acceptedAt", "cancelledAt"] as const)("an invite with %s set makes room for a new one", async (ended) => {
      const organizationId = await seedOrganization(db);
      const email = address();
      await db.insert(organizationInvites).values({ ...inviteFor(organizationId, email), [ended]: new Date() });
      await db.insert(organizationInvites).values(inviteFor(organizationId, email));
      const rows = await db.select().from(organizationInvites).where(eq(organizationInvites.email, email));
      expect(rows).toHaveLength(2);
    });

    it("an expired invite is still open, so it blocks a second one", async () => {
      const organizationId = await seedOrganization(db);
      const email = address();
      await db.insert(organizationInvites).values({
        ...inviteFor(organizationId, email),
        createdAt: new Date(0),
        expiresAt: new Date(1),
      });
      const error = await pgErrorOf(db.insert(organizationInvites).values(inviteFor(organizationId, email)));
      expect(error.constraint_name).toBe(ONE_OPEN_KEY);
    });

    it.each([
      ["an address that is not lowercase", "email_lowercase", { email: "Someone@example.test" }],
      ["a token that was not hashed", "token_hash_shape", { tokenHash: randomBytes(32).toString("base64url") }],
      ["a hash in uppercase", "token_hash_shape", { tokenHash: hashToken("any").toUpperCase() }],
      ["a hash with something after it", "token_hash_shape", { tokenHash: `${hashToken("any")}\n` }],
      ["an expiry at its creation", "expires_after_created", { createdAt: new Date(1), expiresAt: new Date(1) }],
      ["an invite both accepted and cancelled", "one_ending", { acceptedAt: new Date(), cancelledAt: new Date() }],
    ])("refuses %s", async (_what, check, values) => {
      const organizationId = await seedOrganization(db);
      const error = await pgErrorOf(
        db.insert(organizationInvites).values({ ...inviteFor(organizationId, address()), ...values })
      );
      expect(error.code).toBe(CHECK_VIOLATION);
      expect(error.constraint_name).toBe(`organization_invites_${check}`);
    });

    it.each([
      ["accepted", "cancelled", { acceptedAt: new Date() }, { cancelledAt: new Date() }],
      ["cancelled", "accepted", { cancelledAt: new Date() }, { acceptedAt: new Date() }],
    ])("an invite already %s cannot be %s afterward", async (_was, _then, first, second) => {
      const organizationId = await seedOrganization(db);
      const [{ id }] = await db
        .insert(organizationInvites)
        .values({ ...inviteFor(organizationId, address()), ...first })
        .returning();
      const error = await pgErrorOf(
        db.update(organizationInvites).set(second).where(eq(organizationInvites.id, id))
      );
      expect(error.constraint_name).toBe("organization_invites_one_ending");
    });

    it("deleting the accounts an invite names keeps the invite; deleting the organization deletes it", async () => {
      const organizationId = await seedOrganization(db);
      const userId = await insertTestUser(db);
      const [invite] = await db
        .insert(organizationInvites)
        .values({
          ...inviteFor(organizationId, address()),
          invitedBy: userId,
          acceptedBy: userId,
          cancelledBy: userId,
        })
        .returning();
      const read = () => db.select().from(organizationInvites).where(eq(organizationInvites.id, invite.id));

      await db.delete(users).where(eq(users.id, userId));
      expect(await read()).toEqual([{ ...invite, invitedBy: null, acceptedBy: null, cancelledBy: null }]);

      await db.delete(organizations).where(eq(organizations.id, organizationId));
      expect(await read()).toEqual([]);
    });
  });

  describe("applied to a database that stops at the migration before it", () => {
    let stopped: DatabaseBefore;
    const userId = randomUUID();

    beforeAll(async () => {
      stopped = await databaseBefore(MIGRATION_TAG);
      await stopped.db.execute(sql`
        INSERT INTO users (id, email, email_verified) VALUES (${userId}, ${`someone-${userId}@example.test`}, true)
      `);
    }, 120_000);

    afterAll(async () => {
      await stopped?.close();
    });

    async function state() {
      const [row] = await stopped.db.execute(sql`
        SELECT to_regclass('public.organization_invites') IS NOT NULL AS has_table,
               (SELECT count(*) FROM drizzle.__drizzle_migrations)::int AS applied
      `);
      return { hasTable: row.has_table, applied: Number(row.applied) };
    }

    it("sets its three timeouts for its own transaction", async () => {
      expect(await stopped.timeoutsItSets()).toEqual({
        inside: { lock: "3s", statement: "30s", idle: "10s" },
        after: { lock: "0", statement: "0", idle: "0" },
      });
      expect((await state()).hasTable).toBe(false);
    });

    it(
      "gives up within seconds while a write to users is open, leaves nothing behind, and applies once it is gone",
      async () => {
        const before = await state();
        const { error, elapsed } = await stopped.applyWhileOpen(
          "UPDATE users SET current_period_calls = current_period_calls + 1"
        );
        expect(error.code).toBe(LOCK_NOT_AVAILABLE);
        expect(elapsed).toBeGreaterThanOrEqual(2_500);
        expect(elapsed).toBeLessThan(10_000);
        expect(await state()).toEqual(before);

        await stopped.applyIt();
        expect(await state()).toEqual({ hasTable: true, applied: before.applied + 1 });
      },
      60_000
    );
  });
});
