import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { teamRefusal, withTeamRoute } from "@/lib/with-team-route";
import { cancelInvite } from "@/gateway/organizations/invites";

export const dynamic = "force-dynamic";

// DELETE /api/teams/<id>/invites/<inviteId>: cancel an open invitation.
export const DELETE = withTeamRoute<"id" | "inviteId">(async (userId, { ids }) => {
  const result = await cancelInvite(db, { organizationId: ids.id, inviteId: ids.inviteId, actorId: userId });
  return result === "cancelled" ? NextResponse.json({ ok: true }) : teamRefusal(result);
});
