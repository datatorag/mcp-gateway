/** What the Team page is sent. Everything a person may see of a team is
 * decided here, from their own role in it. */
import type { Database, OrganizationRole } from "@datatorag-mcp/db";
import { seatsForSale } from "../billing/seat-purchase";
import { teamSeats, type TeamSeats } from "../billing/team-seats";
import { seatHolders } from "../billing/seats";
import { pendingInvitesOf, teamsWaitingForOwner, type PendingInvite, type WaitingTeam } from "./invites";
import { canCreateTeam } from "./permissions";
import { rosterOf, teamsOf, type RosterMember } from "./store";
import { memberTotals } from "./usage";

export type TeamMember = RosterMember & {
  toolCalls?: number;
  agentRuns?: number;
  /** Set for those who have a seat. A member is told their own only. */
  hasSeat?: true;
};
export type TeamView = {
  id: string;
  name: string;
  role: OrganizationRole;
  members: TeamMember[];
  /** For the owner and admins only. */
  invites?: PendingInvite[];
  /** For the owner and admins of a team that has seats. */
  seats?: TeamSeats;
  /** For the owner, while seats are for sale. */
  mayBuySeats?: true;
};
export type TeamsView = {
  userId: string;
  canCreate: boolean;
  teams: TeamView[];
  /** For whoever may create a team only. */
  waiting?: WaitingTeam[];
};

export async function teamsView(db: Database, userId: string): Promise<TeamsView> {
  const [mine, canCreate] = await Promise.all([teamsOf(db, userId), canCreateTeam(db, userId)]);
  const teams = await Promise.all(
    mine.map(async ({ id, name, role }): Promise<TeamView> => {
      const [roster, seated] = await Promise.all([rosterOf(db, id), seatHolders(db, id)]);
      const members = roster.map((m): TeamMember =>
        seated.has(m.userId) && (role !== "member" || m.userId === userId) ? { ...m, hasSeat: true } : m
      );
      if (role === "member") return { id, name, role, members };
      const [invites, totals, seats] = await Promise.all([
        pendingInvitesOf(db, id),
        memberTotals(db, id),
        teamSeats(db, id, { role, people: members.length, held: seated.size }),
      ]);
      const of = new Map(totals.map(({ userId: who, ...counts }) => [who, counts]));
      return {
        id,
        name,
        role,
        members: members.map((m) => ({ ...m, ...of.get(m.userId) })),
        invites,
        ...(seats ? { seats } : {}),
        ...(role === "owner" && seatsForSale() ? { mayBuySeats: true as const } : {}),
      };
    })
  );
  return { userId, canCreate, teams, ...(canCreate ? { waiting: await teamsWaitingForOwner(db) } : {}) };
}
