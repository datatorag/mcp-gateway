import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { teamRefusal, withTeamRoute } from "@/lib/with-team-route";
import { buySeats, changeSeats } from "@/gateway/billing/seat-purchase";

export const dynamic = "force-dynamic";

// POST /api/teams/<id>/seats { seats, interval }: the address to pay at.
export const POST = withTeamRoute<"id">(async (actorId, { ids, body }) => {
  const result = await buySeats(db, { organizationId: ids.id, actorId, seats: body.seats, interval: body.interval });
  return "refused" in result ? teamRefusal(result.refused) : NextResponse.json(result);
});

// PATCH /api/teams/<id>/seats { from, to, at }: change the number. `at` is the
// preview's, and needed for more of them.
export const PATCH = withTeamRoute<"id">(async (actorId, { ids, body }) => {
  const { from, to, at } = body;
  const result = await changeSeats(db, { organizationId: ids.id, actorId, from, to, at });
  return "refused" in result ? teamRefusal(result.refused) : NextResponse.json(result);
});
