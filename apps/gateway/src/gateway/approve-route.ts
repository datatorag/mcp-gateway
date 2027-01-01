/**
 * Where a user answers a held call ("Ask me first").
 *
 * GET  /approve/<token>       what the call would do; answers nothing
 * POST /approve/<token>/yes   it may run once
 * POST /approve/<token>/no    it may not
 *
 * THE LINK IS NOT ENOUGH. The agent holds it, and an agent that was misled
 * could open it. Every request needs the live dashboard session of the user
 * the call is for. Somebody else's call, a spent one, and one that never was
 * answer alike.
 */
import { Router, type Request, type Response } from "express";
import type { Database } from "@datatorag-mcp/db";
import { SESSION_COOKIE } from "@/lib/cookies";
import { signInHref } from "../lib/sign-in";
import { liveWebSessionUserId } from "../lib/web-session";
import { answerHeldCall, HELD_CALL_TOKEN, waitingCall } from "./held-calls";
import { renderAnswered, renderApprove, renderNothingToApprove } from "./approve-page";

/** Whether a page of ours sent this form. Unlike `sameOriginRequest`, a
 * request that says nothing of where it comes from is refused: every browser
 * says one or the other on a form it posts. */
function fromOurPage(req: Request, baseUrl: string): boolean {
  const { origin } = req.headers;
  return origin === undefined ? req.headers["sec-fetch-site"] === "same-origin" : origin === new URL(baseUrl).origin;
}

export function createApproveRouter(
  db: Database,
  opts: { baseUrl: string; onAnswer?: (userId: string, answer: { tool: string; approved: boolean }) => void }
): Router {
  const router = Router();
  const userOf = (req: Request) => liveWebSessionUserId(db, req.cookies?.[SESSION_COOKIE]);

  router.use("/approve", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    // Not no-referrer: under it a browser posts the page's form with
    // Origin: null, which the check above refuses.
    res.setHeader("Referrer-Policy", "same-origin");
    next();
  });
  const nothing = (res: Response) => void res.status(410).type("html").send(renderNothingToApprove());

  router.get("/approve/:token", async (req, res) => {
    const { token } = req.params;
    if (!HELD_CALL_TOKEN.test(token)) return nothing(res);
    const userId = await userOf(req);
    if (!userId) return res.redirect(signInHref(`/approve/${token}`));
    const view = waitingCall(token, userId);
    if (!view) return nothing(res);
    res.status(200).type("html").send(renderApprove(view, `/approve/${token}`));
  });

  router.post("/approve/:token/:answer", async (req, res) => {
    const { token, answer } = req.params;
    if (!fromOurPage(req, opts.baseUrl)) return void res.status(403).end();
    const userId = await userOf(req);
    if (!userId || !HELD_CALL_TOKEN.test(token) || (answer !== "yes" && answer !== "no")) return nothing(res);
    const approved = answer === "yes";
    const view = answerHeldCall(token, userId, approved);
    if (!view) return nothing(res);
    opts.onAnswer?.(userId, { tool: view.tool, approved });
    res.status(200).type("html").send(renderAnswered(approved));
  });

  return router;
}
