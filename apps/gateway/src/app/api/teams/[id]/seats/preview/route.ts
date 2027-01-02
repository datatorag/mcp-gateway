import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { teamRefusal, withTeamRoute } from "@/lib/with-team-route";
import { previewSeats } from "@/gateway/billing/seat-purchase";

export const dynamic = "force-dynamic";

// POST /api/teams/<id>/seats/preview { from, to }: what more seats would cost.
export const POST = withTeamRoute<"id">(async (actorId, { ids, body }) => {
  const result = await previewSeats(db, { organizationId: ids.id, actorId, from: body.from, to: body.to });
  return "refused" in result ? teamRefusal(result.refused) : NextResponse.json(result);
});
