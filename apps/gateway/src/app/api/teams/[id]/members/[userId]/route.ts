import { NextResponse } from "next/server";
import { EVENTS } from "@/lib/analytics";
import { db } from "@/lib/db";
import { teamRefusal, withTeamRoute } from "@/lib/with-team-route";
import { removeMember } from "@/gateway/organizations/store";
import { trackTeam } from "@/gateway/organizations/track";

export const dynamic = "force-dynamic";

// DELETE /api/teams/<id>/members/<userId>: remove a member, or leave when the
// id is the caller's own.
export const DELETE = withTeamRoute<"id" | "userId">(async (actorId, { ids }) => {
  const result = await removeMember(db, { organizationId: ids.id, memberId: ids.userId, actorId });
  if (result !== "removed") return teamRefusal(result);
  trackTeam(actorId, { event: EVENTS.TEAM_MEMBER_REMOVED, properties: { left: ids.userId.toLowerCase() === actorId } });
  return NextResponse.json({ ok: true });
});
