import { and, eq, inArray, ne, or } from "drizzle-orm";
import { PLAN_VALUES, users, type Database } from "@datatorag-mcp/db";
import { planLimits } from "./billing/plans";

/**
 * The user's "Ask me first" setting: whether a person is asked before their
 * own MCP client sends mail, shares a file, invites other people, or deletes
 * for good.
 *
 * Off until the user turns it on, and only a plan that includes it can. A
 * plan that ends does not turn it off: mail would start going out unasked,
 * and nobody would have chosen that. Once off, turning it on again needs the
 * plan again.
 *
 * NO TOOL MAY WRITE IT. A mail that misleads an agent could otherwise have
 * the agent turn it off first. Only a page a signed-in person uses calls
 * `setAskFirst`, and `ask-first-setting.db.test.ts` fails when any other file does.
 */

/** Whether the user is asked. Any value but the exact "off" asks: a value
 * this build does not know must not let a call through unasked. */
export async function asksFirst(db: Database, userId: string): Promise<boolean> {
  const [row] = await db.select({ askFirst: users.askFirst }).from(users).where(eq(users.id, userId)).limit(1);
  return row !== undefined && row.askFirst !== "off";
}

/**
 * Turns the setting on or off, and answers whether it is now what was asked.
 * False means the plan does not include it and nothing changed.
 *
 * One statement decides and writes, so a plan that ends at the same moment
 * is either seen or comes after.
 */
export async function setAskFirst(db: Database, userId: string, on: boolean): Promise<boolean> {
  const includes = PLAN_VALUES.filter((plan) => planLimits(plan).askFirst);
  const changed = await db
    .update(users)
    .set({ askFirst: on ? "on" : "off", updatedAt: new Date() })
    .where(and(eq(users.id, userId), on ? or(inArray(users.plan, includes), ne(users.askFirst, "off")) : undefined))
    .returning({ id: users.id });
  return changed.length > 0;
}
