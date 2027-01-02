/**
 * Who has a seat on a team, and what having one does.
 *
 * A seat is Pro for one person, paid for by the team's owner. A team pays for
 * a number of them, and the people on it hold them in the order they joined,
 * the owner first. That is worked out from the members each time and stored
 * nowhere, so it cannot differ from them.
 *
 * LOCKS. Whoever changes a team holds its row, then takes the lock on each
 * person's plan, in the order of their ids. A person's own subscription takes
 * only the second, so the two cannot wait on each other.
 */
import { eq, isNotNull, sql } from "drizzle-orm";
import {
  organizationBilling,
  organizationMembers,
  users,
  type Database,
  type SubscriptionStatus,
  type Tx,
} from "@datatorag-mcp/db";
import { lockPlan, setSeat } from "./own-plan";

/** The states in which a team's seats count. Past due is one: while Stripe is
 * still trying to charge, one expired card does not stop a whole team. Stripe
 * ends it by moving the subscription to `unpaid` or `canceled`. */
export const SEATS_COUNT: readonly SubscriptionStatus[] = ["active", "trialing", "past_due"];

async function hasSeat(tx: Tx, userId: string): Promise<boolean> {
  const [row] = await tx.execute<{ it: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1
      FROM (
        SELECT m.user_id, b.seats,
               row_number() OVER (
                 PARTITION BY m.organization_id
                 ORDER BY (m.role = 'owner') DESC, m.created_at, m.user_id
               ) AS place
        FROM organization_members m
        JOIN organization_billing b ON b.organization_id = m.organization_id
        JOIN organizations o ON o.id = m.organization_id AND o.deleted_at IS NULL
        WHERE b.status IN (${sql.join(SEATS_COUNT.map((s) => sql`${s}`), sql`, `)})
          AND m.organization_id IN (SELECT organization_id FROM organization_members WHERE user_id = ${userId})
      ) held
      WHERE user_id = ${userId} AND place <= seats
    ) AS it
  `);
  return row.it;
}

/** Brings one person's plan in line with the seats there are. */
async function settle(tx: Tx, userId: string): Promise<void> {
  await lockPlan(tx, userId);
  await setSeat(tx, userId, await hasSeat(tx, userId));
}

/** Brings everybody on the team in line, and whoever has just left it. The
 * caller holds the team's row. Does nothing for a team that never paid. */
export async function settleTeam(tx: Tx, organizationId: string, left: string[] = []): Promise<void> {
  const [billed] = await tx
    .select({ id: organizationBilling.organizationId })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  if (!billed) return;
  const members = await tx
    .select({ id: organizationMembers.userId })
    .from(organizationMembers)
    .where(eq(organizationMembers.organizationId, organizationId));
  const people = [...new Set([...members.map((m) => m.id), ...left])].sort();
  for (const userId of people) await settle(tx, userId);
}

/** The nightly pass: everybody who is on a team that has paid, or is kept as
 * having a seat. It is for what no code of ours sees, such as a person's
 * account being deleted, which frees their seat. One transaction each, so one
 * failure leaves the others done. */
export async function settleEverybody(db: Database): Promise<{ checked: number; failed: number }> {
  const onPaidTeams = await db
    .selectDistinct({ id: organizationMembers.userId })
    .from(organizationMembers)
    .innerJoin(organizationBilling, eq(organizationBilling.organizationId, organizationMembers.organizationId));
  const kept = await db.select({ id: users.id }).from(users).where(isNotNull(users.planWithoutSeat));
  const people = new Set([...onPaidTeams, ...kept].map((p) => p.id));
  let failed = 0;
  for (const userId of people) {
    try {
      await db.transaction((tx) => settle(tx, userId));
    } catch (err) {
      failed++;
      console.error("[seats] could not settle a person:", err instanceof Error ? err.message : err);
    }
  }
  return { checked: people.size, failed };
}
