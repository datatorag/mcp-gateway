import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { teamRefusal, withTeamRoute } from "@/lib/with-team-route";
import { openTeamPortal } from "@/gateway/billing/seat-purchase";

export const dynamic = "force-dynamic";

// POST /api/teams/<id>/seats/portal: the address of Stripe's portal for the team.
export const POST = withTeamRoute<"id">(async (actorId, { ids }) => {
  const result = await openTeamPortal(db, { organizationId: ids.id, actorId });
  return "refused" in result ? teamRefusal(result.refused) : NextResponse.json(result);
});
