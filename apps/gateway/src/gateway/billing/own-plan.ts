import { eq, sql } from "drizzle-orm";
import { users, type Plan, type Tx } from "@datatorag-mcp/db";
import { startFreshPeriod } from "../usage/period";
import { planLimits } from "./plans";

/**
 * A person's plan, and the one place that writes it.
 *
 * Every limit reads `users.plan`. For somebody with a seat on a team that is
 * `pro`, and `plan_without_seat` keeps the plan that is their own. For
 * everybody else `plan_without_seat` is null, and `plan` is their own.
 */

/** Holds the person's billing state until the transaction ends. An advisory
 * lock and not their row, which every tool call updates to count itself. */
export async function lockPlan(tx: Tx, userId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`users.plan:${userId}`}, 0))`);
}

async function stored(tx: Tx, userId: string) {
  await lockPlan(tx, userId);
  const [row] = await tx
    .select({ plan: users.plan, planWithoutSeat: users.planWithoutSeat })
    .from(users)
    .where(eq(users.id, userId));
  return row;
}

/** Writes the plan that the person's own subscription gives them. With a seat
 * it is kept for later, and they stay on Pro. It takes the lock itself: a
 * caller that reads something first, to decide the plan, takes it before that
 * read. */
export async function setOwnPlan(tx: Tx, userId: string, plan: Plan): Promise<void> {
  const now = await stored(tx, userId);
  const own = now?.planWithoutSeat == null ? { plan } : { planWithoutSeat: plan };
  await tx.update(users).set({ ...own, updatedAt: new Date() }).where(eq(users.id, userId));
}

/** What a seat gives. */
const SEAT_PLAN: Plan = "pro";

/** Gives the person a seat's plan, or their own back. Nothing happens when it
 * is that way already. The caller holds the lock, taken before it found out
 * whether they have a seat.
 *
 * Somebody who goes back to a plan with a hard stop starts a fresh period:
 * what they used on Pro would stop their agent that minute, often for
 * something the owner did. It is not limited: whoever gets a seat and loses it
 * again starts fresh each time, and takes the fresh count into the next seat.
 * That has to be ruled on before a team can buy seats. */
export async function setSeat(tx: Tx, userId: string, hasSeat: boolean): Promise<void> {
  const now = await stored(tx, userId);
  if (!now || hasSeat === (now.planWithoutSeat !== null)) return;
  const own = now.planWithoutSeat ?? now.plan;
  await tx
    .update(users)
    .set({
      plan: hasSeat ? SEAT_PLAN : own,
      planWithoutSeat: hasSeat ? own : null,
      updatedAt: new Date(),
    })
    .where(eq(users.id, userId));
  if (!hasSeat && planLimits(own).hardCap) await startFreshPeriod(tx, userId);
}
