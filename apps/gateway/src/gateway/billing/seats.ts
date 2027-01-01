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
import { and, eq, inArray, isNotNull, notInArray, sql, type SQL } from "drizzle-orm";
import {
  organizationBilling,
  organizationMembers,
  subscriptions,
  users,
  type Database,
  type OrganizationRole,
  type SubscriptionStatus,
  type Tx,
} from "@datatorag-mcp/db";
import { lockPlan, setSeat } from "./own-plan";

/** The states in which a team's seats count. Past due is one: while Stripe is
 * still trying to charge, one expired card does not stop a whole team. Stripe
 * ends it by moving the subscription to `unpaid` or `canceled`. */
export const SEATS_COUNT: readonly SubscriptionStatus[] = ["active", "trialing", "past_due"];

/** Who holds a seat on the teams that `teams` selects by id. */
const holders = (teams: SQL) => sql`
  SELECT organization_id, name, user_id
  FROM (
    SELECT m.organization_id, o.name, m.user_id, b.seats,
           row_number() OVER (
             PARTITION BY m.organization_id
             ORDER BY (m.role = 'owner') DESC, m.created_at, m.user_id
           ) AS place
    FROM organization_members m
    JOIN organization_billing b ON b.organization_id = m.organization_id
    JOIN organizations o ON o.id = m.organization_id AND o.deleted_at IS NULL
    WHERE b.status IN (${sql.join(SEATS_COUNT.map((s) => sql`${s}`), sql`, `)})
      AND m.organization_id IN (${teams})
  ) ranked
  WHERE place <= seats
`;

/** The names of the teams on which the person has a seat. */
export async function teamsGivingSeat(db: Database | Tx, userId: string): Promise<string[]> {
  const rows = await db.execute<{ name: string }>(sql`
    SELECT name FROM (${holders(sql`SELECT organization_id FROM organization_members WHERE user_id = ${userId}`)}) held
    WHERE user_id = ${userId}
    ORDER BY name, organization_id
  `);
  return rows.map((row) => row.name);
}

/** The states in which Stripe will not charge for a subscription again. In any
 * other one it may, so the person must be able to cancel. */
const OVER: readonly SubscriptionStatus[] = ["canceled", "incomplete_expired"];

/** For somebody with a seat: the teams that give it, and whether they have a
 * subscription of their own that is not over. */
export type Seat = { teams: string[]; hasOwn: boolean };

export async function seatOf(db: Database, userId: string): Promise<Seat | undefined> {
  const [teams, [own]] = await Promise.all([
    teamsGivingSeat(db, userId),
    db
      .select({ id: subscriptions.id })
      .from(subscriptions)
      .where(and(eq(subscriptions.userId, userId), notInArray(subscriptions.status, [...OVER])))
      .limit(1),
  ]);
  return teams.length > 0 ? { teams, hasOwn: own !== undefined } : undefined;
}

/** The people who have a seat on the team. */
export async function seatHolders(db: Database, organizationId: string): Promise<Set<string>> {
  const rows = await db.execute<{ user_id: string }>(holders(sql`SELECT ${organizationId}::uuid`));
  return new Set(rows.map((row) => row.user_id));
}

/** Whether somebody who joins the team now gets a seat; null for a team
 * without any. An owner who joins does, being first. */
export async function seatForNext(
  db: Database,
  organizationId: string,
  role: OrganizationRole
): Promise<boolean | null> {
  const [team] = await db
    .select({ seats: organizationBilling.seats })
    .from(organizationBilling)
    .where(and(eq(organizationBilling.organizationId, organizationId), inArray(organizationBilling.status, [...SEATS_COUNT])));
  if (!team?.seats) return null;
  return role === "owner" || (await seatHolders(db, organizationId)).size < team.seats;
}

/** Brings one person's plan in line with the seats there are. */
async function settle(tx: Tx, userId: string): Promise<void> {
  await lockPlan(tx, userId);
  await setSeat(tx, userId, (await teamsGivingSeat(tx, userId)).length > 0);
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
