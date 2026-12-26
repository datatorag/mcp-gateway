import { NextResponse } from "next/server";
import { EVENTS } from "@/lib/analytics";
import { db } from "@/lib/db";
import { teamRefusal, withTeamRoute } from "@/lib/with-team-route";
import { reinviteOwner } from "@/gateway/organizations/invites";
import { canCreateTeam } from "@/gateway/organizations/permissions";
import { deliverInvite } from "@/gateway/organizations/send-invite";
import { trackTeam } from "@/gateway/organizations/track";

export const dynamic = "force-dynamic";

// POST /api/teams/<id>/owner-invite { ownerEmail }: name the owner again,
// while the team has none. The link sent before stops working.
export const POST = withTeamRoute<"id">(async (userId, { ids, body }) => {
  if (!(await canCreateTeam(db, userId))) return teamRefusal("not_found");
  const made = await reinviteOwner(db, { organizationId: ids.id, actorId: userId, ownerAddress: body.ownerEmail });
  if ("refused" in made) return teamRefusal(made.refused, String(body.ownerEmail ?? "").trim());
  const sent = await deliverInvite(db, { senderId: userId, teamName: made.name, role: "owner", ...made });
  trackTeam(userId, { event: EVENTS.TEAM_INVITE_SENT, properties: { role: "owner", emailed: sent.emailed } });
  return NextResponse.json(sent, { status: 201 });
});
