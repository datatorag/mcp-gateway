import { NextResponse } from "next/server";
import { EVENTS } from "@/lib/analytics";
import { db } from "@/lib/db";
import { teamRefusal, withTeamRoute } from "@/lib/with-team-route";
import { inviteMember } from "@/gateway/organizations/invites";
import { deliverInvite } from "@/gateway/organizations/send-invite";
import { trackTeam } from "@/gateway/organizations/track";

export const dynamic = "force-dynamic";

// POST /api/teams/<id>/invites { email, role }: invite one address, as a
// member unless the body says admin. Nothing here can ask for an owner.
export const POST = withTeamRoute<"id">(async (userId, { ids, body }) => {
  const role = body.role === "admin" ? "admin" : "member";
  const made = await inviteMember(db, { organizationId: ids.id, actorId: userId, address: body.email, role });
  if ("refused" in made) return teamRefusal(made.refused, String(body.email ?? "").trim());
  const sent = await deliverInvite(db, { senderId: userId, role, ...made });
  trackTeam(userId, { event: EVENTS.TEAM_INVITE_SENT, properties: { role, emailed: sent.emailed } });
  return NextResponse.json(sent, { status: 201 });
});
