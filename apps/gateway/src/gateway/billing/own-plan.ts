import { eq, sql } from "drizzle-orm";
import { users, type Plan, type Tx } from "@datatorag-mcp/db";

/** Holds the person's billing state until the transaction ends. An advisory
 * lock and not their row, which every tool call updates to count itself. */
export async function lockPlan(tx: Tx, userId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`users.plan:${userId}`}, 0))`);
}

/** Writes the plan that the person's own subscription gives them. The one
 * place that writes `users.plan`. It takes the lock itself: a caller that
 * reads something first, to decide the plan, takes it before that read. */
export async function setOwnPlan(tx: Tx, userId: string, plan: Plan): Promise<void> {
  await lockPlan(tx, userId);
  await tx.update(users).set({ plan, updatedAt: new Date() }).where(eq(users.id, userId));
}
