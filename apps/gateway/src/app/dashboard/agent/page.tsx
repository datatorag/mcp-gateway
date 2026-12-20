import { redirect } from "next/navigation";
import { getSessionUserId } from "@/lib/session";
import { db } from "@/lib/db";
import { loadConnectionsView } from "@/gateway/connections-view";
import { shapeText } from "@/gateway/agent/suggestion-generator";
import { getSkillBySlug, runAccountsFrom, servicesFor, skillDeepLink, skillRunMessage } from "@/lib/skills";
import { listConnectedAccounts } from "@/gateway/connected-accounts";
import { accessFor, displayableAccounts } from "@/gateway/access/access";
import { claimSelfReportPrompt } from "@/gateway/self-report";
import { AgentClient } from "./agent-client";

export const dynamic = "force-dynamic";

/** `?welcome=1` is set by the post-login redirect - for every login, not just
 * a new user's - and is the only way this page can tell "landed here" from
 * "navigated here".
 *
 * `?signup=1` rides along on the signup landing only, so the pair of params
 * says WHICH login this was, and that is what `landed_from` carries into the
 * event. It is read HERE, server-side, rather than in the client: the signup
 * conversion effect deletes that param from the URL on mount, so a client-side
 * read would be racing a strip that is meant to happen.
 *
 * THE SESSION CHECK IS NOT REDUNDANT WITH THE MIDDLEWARE. `proxy.ts` gates
 * `/dashboard/*` on the session cookie being PRESENT, not valid, so any
 * non-empty value walks past it and this route rendered its shell to anyone
 * holding a made-up cookie. No data leaked (every API behind it answers 401),
 * but this route is the one being promoted to the default post-login
 * destination, and the surface a new user lands on should not be the surface
 * with the weakest check.
 *
 * The class fix is the middleware validating the token so per-page checks can
 * be retired; it is tracked separately and does not gate this. Until then, a
 * route that matters checks for itself.
 *
 * Note for anyone verifying this page locally: a forged cookie no longer gets
 * you here, which was previously the easy way to render it without signing in.
 * That is the point of the change. Use a real session. */
export default async function AgentPage({
  searchParams,
}: {
  searchParams: Promise<{
    welcome?: string;
    signup?: string;
    thread?: string;
    connected?: string;
    connect_error?: string;
    prompt?: string;
    skill?: string;
    landing?: string;
  }>;
}) {
  const params = await searchParams;
  const userId = await getSessionUserId();
  // A PRESENT BUT INVALID session (expired, revoked) reaches this check
  // rather than the middleware, which gates on presence alone. On the skill
  // deep link (SCRUM-223) the bounce must carry the slug exactly as the
  // middleware's does, or a campaign click from a user whose old session has
  // lapsed lands on a generic agent page after login. Only a published slug
  // is carried; anything else bounces plain, through the same literal every
  // dashboard route uses (the route-session-checks guard reads it).
  const lapsedSkill =
    !userId && typeof params.skill === "string" && (await getSkillBySlug(params.skill))
      ? params.skill
      : null;
  if (lapsedSkill) redirect(`/auth/login?next=${encodeURIComponent(skillDeepLink(lapsedSkill))}`);
  if (!userId) redirect("/auth/login");
  // The connection state, loaded HERE (SCRUM-206). This is a server
  // component that already holds the user's id, so the answer the empty
  // state branches on is known before first paint; asking the browser to go
  // and find it again after mount is what put a wrong-biased "unknown" state
  // in front of every new user. Same loader as /api/connections, so the
  // shape cannot drift from what a later refetch returns.
  const { welcome, signup, thread, connected, connect_error, prompt, skill, landing } = params;
  const initialConnections = await loadConnectionsView(db, userId);
  // SCRUM-480: "How did you find DataToRAG?", asked on the signup landing
  // and nowhere else. The claim is the user's own state, not the URL: the
  // params only say which landing this is, the row says whether it was asked.
  const askSource = signup === "1" && welcome === "1" && (await claimSelfReportPrompt(db, userId));

  // SEED BY IDENTIFIER, NEVER BY CONTENT (SCRUM-118). The dashboard's prompt
  // cards link here with a SHAPE ID from the suggestion catalogue (SCRUM-110),
  // and the text is resolved HERE, server-side, from that catalogue. A free
  // string in this parameter is IGNORED, not sanitised: the seeded prompt is
  // auto-submitted to an agent holding write scopes on the user's accounts,
  // so a crafted link must have no payload to carry - an id that does not
  // resolve seeds nothing at all. Sanitising instead would invite widening.
  const seedPrompt =
    typeof prompt === "string" && /^[a-z_]{1,40}$/.test(prompt) ? shapeText(prompt) : null;

  // THE SKILL DEEP LINK (SCRUM-223), under the same rule: the slug names a
  // published skill in the one catalogue or it names nothing. The client
  // receives the skill's services (so it can route to connect first) and the
  // run message the catalogue composes; free text in the parameter is
  // ignored, not sanitised, because the message is auto-submitted to an
  // agent holding write scopes on the user's accounts.
  const seedSkillSource =
    typeof skill === "string" && /^[a-z0-9-]{1,80}$/.test(skill)
      ? await getSkillBySlug(skill, userId)
      : null;
  const seedSkill = seedSkillSource
    ? {
        slug: seedSkillSource.slug,
        title: seedSkillSource.title,
        layer: seedSkillSource.layer,
        services: servicesFor(seedSkillSource),
        // The run is handed its accounts (SCRUM-240) so it never asks which
        // to cover; the chat route recomputes this text from the same rows.
        message: skillRunMessage(
          seedSkillSource,
          runAccountsFrom(await displayableAccounts(await listConnectedAccounts(db, userId), accessFor(db, userId)))
        ),
      }
    : null;
  return (
    <AgentClient
      isDefaultView={welcome === "1"}
      landedFrom={signup === "1" ? "signup" : "login"}
      askSource={askSource}
      // The connect round trip's return leg (SCRUM-78): which conversation to
      // reopen, and whether the connect finished. The ids are validated
      // client-side against the service registry / the user's own threads, so
      // a mangled param degrades to a normal landing rather than an error.
      resumeThreadId={typeof thread === "string" && thread !== "" ? thread : null}
      connectedService={
        typeof connected === "string" && connected !== "" ? connected : null
      }
      // SCRUM-96: a connect with nowhere to return to lands here, in a NEW
      // thread, led by what the account can now do. Only without a thread: a
      // connect that started in one is the SCRUM-78 continuation instead.
      connectLanding={
        landing === "connect" && typeof connected === "string" && connected !== "" && !thread
          ? connected
          : null
      }
      connectError={
        typeof connect_error === "string" && connect_error !== ""
          ? connect_error
          : null
      }
      seedPrompt={seedPrompt}
      seedSkill={seedSkill}
      initialConnections={initialConnections}
    />
  );
}
