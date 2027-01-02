/** What the Team page is told about a team's seats. */
import { eq } from "drizzle-orm";
import { organizationBilling, type Database, type OrganizationRole, type SubscriptionStatus } from "@datatorag-mcp/db";
import { SEATS_COUNT } from "./seats";

export type TeamSeats = {
  /** Paid for. */
  paid: number;
  /** Of those, held by nobody. */
  open: number;
  /** People on the team who have none. */
  without: number;
  /** For the owner only, who pays. */
  billing?: { pastDue: boolean; renewsAt: Date | null; endsAt: Date | null };
};

/** `null` for a team that has no seats, or none any more. */
export async function teamSeats(
  db: Database,
  organizationId: string,
  team: { role: OrganizationRole; people: number; held: number }
): Promise<TeamSeats | null> {
  const [row] = await db.select().from(organizationBilling).where(eq(organizationBilling.organizationId, organizationId));
  if (!row || row.seats === 0 || !SEATS_COUNT.includes(row.status as SubscriptionStatus)) return null;
  return {
    paid: row.seats,
    open: row.seats - team.held,
    without: team.people - team.held,
    ...(team.role === "owner"
      ? { billing: { pastDue: row.status === "past_due", renewsAt: row.currentPeriodEnd, endsAt: row.endsAt } }
      : {}),
  };
}
