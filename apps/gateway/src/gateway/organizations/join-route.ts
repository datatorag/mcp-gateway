/**
 * The invitation link's routes.
 *
 * GET  /join/<token>                the page; spends nothing, because mail
 *                                   scanners open links on their own
 * POST /join/<token>                joins, or starts sign-in when the browser
 *                                   has no session
 * POST /join/<token>/other-account  ends this browser's session and signs in
 *                                   again, for a link made for another address
 * GET  /join/resume                 where either sign-in comes back to
 *
 * The token stays out of every other address: across sign-in it is in a
 * one-shot cookie, never in `next`. Anything else under /join/ gets the same
 * page as a used link, not the app's: a link pasted with one character too
 * many still holds the token, and the app's pages report their address.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { eq } from "drizzle-orm";
import { users, type Database } from "@datatorag-mcp/db";
import { oneShotCookie, SESSION_COOKIE } from "@/lib/cookies";
import { EVENTS } from "../../lib/analytics";
import { signInHref } from "../../lib/sign-in";
import { liveWebSessionUserId } from "../../lib/web-session";
import { signOutBrowser } from "../end-web-session";
import { acceptInvite, INVITE_TOKEN, joinedBy, readInvite } from "./invites";
import { renderJoin, renderJoined, renderJoinFailed, renderJoinGone, renderJoinOtherAccount } from "./join-page";
import { trackTeam } from "./track";

export const JOIN_COOKIE = "dtr_join";
const RESUME_PATH = "/join/resume";
const JOINED_HREF = "/dashboard";

function send(res: Response, status: number, html: string): void {
  res.status(status).type("html").send(html);
}

function baseHeaders(res: Response): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  // The token is in this page's address, so never in a Referer to another
  // site. Not no-referrer, under which a browser posts the page's own form
  // with Origin: null and the POST refuses it.
  res.setHeader("Referrer-Policy", "same-origin");
}

/** `PostgresError 23505`: enough to look an error up by. */
function errorKind(err: unknown): string {
  if (!(err instanceof Error)) return "unknown";
  const inner = err.cause instanceof Error ? err.cause : err;
  const code = (inner as { code?: unknown }).code;
  return typeof code === "string" ? `${inner.name} ${code}` : inner.name;
}

export function createJoinRouter(db: Database, opts: { baseUrl: string }): Router {
  const router = Router();
  const secure = opts.baseUrl.startsWith("https");
  // Every press must name it. Stricter than `sameOriginRequest`, which lets a
  // missing Origin by: one of these signs the browser out, and a browser
  // always names the Origin of a form it posts.
  const ownOrigin = new URL(opts.baseUrl).origin;

  async function signedIn(req: Request): Promise<{ id: string; email: string } | null> {
    const userId = await liveWebSessionUserId(db, req.cookies?.[SESSION_COOKIE]);
    if (!userId) return null;
    const [user] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
    return user ?? null;
  }

  function signInAndReturn(res: Response, token: string): void {
    res.cookie(JOIN_COOKIE, token, oneShotCookie(secure));
    res.redirect(303, signInHref(RESUME_PATH));
  }

  router.get(RESUME_PATH, (req, res) => {
    baseHeaders(res);
    const token = req.cookies?.[JOIN_COOKIE];
    res.clearCookie(JOIN_COOKIE, { path: "/" });
    if (typeof token !== "string" || !INVITE_TOKEN.test(token)) {
      send(res, 410, renderJoinGone(JOINED_HREF));
      return;
    }
    // Without `signup=1`, which sign-in adds for a new user: it reports an
    // advertising conversion, and an invitation is not one.
    res.redirect(`/join/${token}`);
  });

  router.get("/join/:token", async (req, res, next) => {
    const { token } = req.params;
    if (!INVITE_TOKEN.test(token)) {
      next();
      return;
    }
    baseHeaders(res);
    const [invite, user] = await Promise.all([readInvite(db, token), signedIn(req)]);
    if (!invite) {
      const joined = user && (await joinedBy(db, token, user.id));
      if (joined) send(res, 200, renderJoined(joined.teamName, JOINED_HREF));
      else send(res, 410, renderJoinGone(JOINED_HREF));
      return;
    }
    const action = `/join/${token}`;
    if (user && user.email.toLowerCase() !== invite.address) {
      send(res, 403, renderJoinOtherAccount(invite, { action: `${action}/other-account`, current: user.email }));
      return;
    }
    send(res, 200, renderJoin(invite, { action, signedIn: user !== null }));
  });

  router.post("/join/:token", async (req, res, next) => {
    const { token } = req.params;
    if (!INVITE_TOKEN.test(token)) {
      next();
      return;
    }
    baseHeaders(res);
    if (req.headers.origin !== ownOrigin) {
      res.status(403).end();
      return;
    }
    const user = await signedIn(req);
    if (!user) {
      if (await readInvite(db, token)) signInAndReturn(res, token);
      else send(res, 410, renderJoinGone(JOINED_HREF));
      return;
    }
    const result = await acceptInvite(db, { token, userId: user.id });
    if ("joined" in result && result.joined) {
      trackTeam(user.id, { event: EVENTS.TEAM_JOINED, properties: { role: result.role } });
    }
    // The page says what happened, whatever it was: joined, used, or made for
    // another address.
    res.redirect(303, `/join/${token}`);
  });

  router.post("/join/:token/other-account", async (req, res, next) => {
    const { token } = req.params;
    if (!INVITE_TOKEN.test(token)) {
      next();
      return;
    }
    baseHeaders(res);
    if (req.headers.origin !== ownOrigin) {
      res.status(403).end();
      return;
    }
    await signOutBrowser(db, req, res);
    signInAndReturn(res, token);
  });

  router.all("/join/*rest", (_req, res) => {
    baseHeaders(res);
    send(res, 410, renderJoinGone(JOINED_HREF));
  });

  // Answered here, not by Express's own handler: that one logs the error's
  // stack, and outside production sends it. The log gets the error's kind and
  // code, never its words, which can hold an address. A target that cannot be decoded goes on to `quietDecodeErrors`.
  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof URIError || res.headersSent) {
      next(err);
      return;
    }
    console.error("[join] failed:", errorKind(err));
    baseHeaders(res);
    send(res, 500, renderJoinFailed());
  });

  return router;
}
