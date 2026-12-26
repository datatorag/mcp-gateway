import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { withRoute } from "@/lib/with-route";
import { seesTeams } from "@/gateway/organizations/permissions";
import { users } from "@datatorag-mcp/db";

/** A menu item is not worth the rest of the answer. */
function openTeams(userId: string): Promise<boolean> {
  return seesTeams(db, userId).catch((err: unknown) => {
    console.error("[me] teams could not be read:", err instanceof Error ? err.name : "unknown");
    return false;
  });
}

// GET /api/me — return current user info
export const GET = withRoute(async (userId) => {
  const mine = db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      avatarUrl: users.avatarUrl,
      // SCRUM-231: the dashboard promo banner hides for a paying customer.
      // Same denormalised column the checkout route refuses "Already on Pro"
      // from, so the banner and the checkout agree on who is paying.
      plan: users.plan,
      // SCRUM-302. The caller's OWN role, for the dashboard rail: the admin
      // entry renders only when this says "admin". Presentation only — every
      // admin surface re-reads the column server-side, so a client that lies
      // to itself about this gains nothing.
      role: users.role,
      // SCRUM-410: whether this user dismissed the note under the Google
      // connect button. Sent as a boolean; the time itself is nobody's
      // business on the client.
      connectHelperDismissedAt: users.connectHelperDismissedAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  // Whether the menu has a Team item. Presentation only, like `role`: the page
  // and its routes ask for themselves.
  const [[user], teams] = await Promise.all([mine, openTeams(userId)]);

  if (!user) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  const { connectHelperDismissedAt, ...rest } = user;
  return NextResponse.json({
    user: { ...rest, connectHelperDismissed: connectHelperDismissedAt != null, seesTeams: teams },
  });
});
