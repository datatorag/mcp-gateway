import { NextRequest, NextResponse } from "next/server";
import { TEAM_REFUSALS, type TeamRefusal } from "@/gateway/organizations/copy";
import { seesTeams } from "@/gateway/organizations/permissions";
import { db } from "./db";
import { sameOriginWrite } from "./with-admin-route";
import { withRoute } from "./with-route";

/** A refusal as the page is told it: a code to act on, and words to show. */
export function teamRefusal(code: TeamRefusal, address = ""): Response {
  const { status, say } = TEAM_REFUSALS[code];
  return NextResponse.json({ error: say(address), code }, { status });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `withRoute` for the team routes. A person teams are not open to gets the
 * same 404 as for a team that does not exist, and so does an id in the path
 * that is not one. A write must come from our own page. `P` names the ids in
 * the path. The body is an object, empty when there is none.
 */
export function withTeamRoute<P extends string = never>(
  handler: (userId: string, input: { ids: Record<P, string>; body: Record<string, unknown> }) => Promise<Response>
) {
  const route = withRoute<{ params: Promise<Record<P, string>> }>(
    async (userId, req: NextRequest, ctx) => {
      // Next types `params` as always there, and passes none to a route with no
      // ids in its path.
      const named = Object.entries<string>((await ctx.params) ?? {});
      if (!named.every(([, id]) => UUID.test(id))) return teamRefusal("not_found");
      // As the database writes them, so that two of them can be compared.
      const ids = Object.fromEntries(named.map(([name, id]) => [name, id.toLowerCase()])) as Record<P, string>;
      if (!(await seesTeams(db, userId))) return teamRefusal("not_found");
      if (!sameOriginWrite(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      const parsed: unknown = req.method === "GET" ? null : await req.json().catch(() => null);
      const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
      return handler(userId, { ids, body });
    },
    { logContext: "[teams] route failed" }
  );
  // `ctx` required: the production build refuses a route with ids in its path
  // whose second argument may be missing.
  return (req: NextRequest, ctx: { params: Promise<Record<P, string>> }) => route(req, ctx);
}
