/** Team events, under the id of the person who acted. Never an address, a
 * team name, or somebody else's id. Never throws. */
import type { OrganizationRole } from "@datatorag-mcp/db";
import { EVENTS } from "../../lib/analytics";
import { getPosthog } from "../../lib/posthog-server";

type TeamEvent =
  | { event: typeof EVENTS.TEAM_CREATED; properties: { emailed: boolean } }
  | { event: typeof EVENTS.TEAM_INVITE_SENT; properties: { role: OrganizationRole; emailed: boolean } }
  | { event: typeof EVENTS.TEAM_JOINED; properties: { role: OrganizationRole } }
  | { event: typeof EVENTS.TEAM_MEMBER_REMOVED; properties: { left: boolean } };

export function trackTeam(userId: string, { event, properties }: TeamEvent): void {
  try {
    getPosthog()?.capture({ distinctId: userId, event, properties });
  } catch (err) {
    console.warn(`[track] ${event} failed:`, err instanceof Error ? err.message : err);
  }
}
