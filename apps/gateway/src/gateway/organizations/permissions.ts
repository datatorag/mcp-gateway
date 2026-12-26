/** Who teams are open to. Two questions, kept apart. */
import type { Database } from "@datatorag-mcp/db";
import { isAdmin } from "../admin";
import { teamsOf } from "./store";

/** Creating a team, and naming its owner again: platform staff only. */
export function canCreateTeam(db: Database, userId: string): Promise<boolean> {
  return isAdmin(db, userId);
}

/** Seeing the Team page and calling its routes: whoever may create a team,
 * and anyone in one. To everybody else they do not exist. */
export async function seesTeams(db: Database, userId: string): Promise<boolean> {
  return (await teamsOf(db, userId)).length > 0 || (await canCreateTeam(db, userId));
}
