import { redirect } from "next/navigation";
import { getSessionUserId } from "@/lib/session";
import { DashboardClient } from "./dashboard-client";

export const dynamic = "force-dynamic";

/**
 * THE SESSION CHECK IS NOT REDUNDANT WITH THE MIDDLEWARE. `proxy.ts` gates
 * `/dashboard/*` on the session cookie being PRESENT, not valid, so any
 * non-empty value walked past it and this route rendered its shell to anyone.
 * Nothing behind it was reachable, every API answers 401, but rendering the
 * signed-in furniture to a stranger is not a property this route should have.
 *
 * THE ENUMERATED STATE, because a count from memory got this wrong twice.
 * These routes under `/dashboard` render a page and resolve the session before
 * rendering anything: this one, `agent`, `billing`, `connections`,
 * `connections/[service]`, `skills`, `team`, `usage`, and `usage/[tool]`. The
 * admin pages, `admin`, `admin/tests`, and `admin/tests/[runId]`, ask
 * `requireAdminPage`, which resolves it too. `api-keys` and `mcp-config` are
 * bare redirects here and render nothing.
 *
 * The list is spelled out rather than counted because "all N routes are
 * covered" is a claim about a set, and asserting one without listing it is how
 * two unchecked routes survived a review that believed there were four. What
 * holds the claim is `route-session-checks.test.ts`, which walks the directory.
 *
 * The class fix is the middleware validating the token so these per-page
 * checks can all be retired together; it is tracked separately.
 */
export default async function DashboardPage() {
  const userId = await getSessionUserId();
  if (!userId) redirect("/auth/login");
  return <DashboardClient />;
}
