import { NextResponse } from "next/server";
import { EVENTS } from "@/lib/analytics";
import { db } from "@/lib/db";
import { teamRefusal, withTeamRoute } from "@/lib/with-team-route";
import { createTeam } from "@/gateway/organizations/invites";
import { canCreateTeam } from "@/gateway/organizations/permissions";
import { deliverInvite } from "@/gateway/organizations/send-invite";
import { trackTeam } from "@/gateway/organizations/track";
import { teamsView } from "@/gateway/organizations/view";

export const dynamic = "force-dynamic";

// GET /api/teams: the signed-in person's teams, as their role in each allows.
export const GET = withTeamRoute(async (userId) => NextResponse.json(await teamsView(db, userId)));

// POST /api/teams { name, ownerEmail }: make a team and invite its owner.
export const POST = withTeamRoute(async (userId, { body }) => {
  if (!(await canCreateTeam(db, userId))) return teamRefusal("not_found");
  const made = await createTeam(db, { creatorId: userId, name: body.name, ownerAddress: body.ownerEmail });
  if ("refused" in made) return teamRefusal(made.refused, String(body.ownerEmail ?? "").trim());
  const sent = await deliverInvite(db, { senderId: userId, teamName: made.name, role: "owner", ...made });
  trackTeam(userId, { event: EVENTS.TEAM_CREATED, properties: { emailed: sent.emailed } });
  return NextResponse.json({ id: made.organizationId, ...sent }, { status: 201 });
});
