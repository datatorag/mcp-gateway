/**
 * The invitation page's two buttons, pressed in a real Chrome. Both POSTs
 * refuse a request that does not name our Origin, a missing one included, so
 * this shows that a real press does name it (see
 * `connect-link-route.browser.test.ts`).
 *
 * Skips where no Chrome is installed (see test-utils/headless-chrome.ts).
 */
import { createServer, type Server } from "node:http";
import express, { type Router } from "express";
import cookieParser from "cookie-parser";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { findChrome, launchChrome, type Chrome } from "../../test-utils/headless-chrome";
import { pressForm } from "../../test-utils/press-form";

const signedIn = vi.hoisted(() => ({ as: null as string | null }));
vi.mock("./invites", () => ({
  INVITE_TOKEN: /^[A-Za-z0-9_-]{43}$/,
  readInvite: async () => ({ teamName: "Acme", address: "tom@example.test", role: "member", invitedBy: "ana@example.test" }),
}));
vi.mock("../../lib/web-session", () => ({ liveWebSessionUserId: async () => signedIn.as }));
vi.mock("../end-web-session", () => ({ signOutBrowser: async () => signedIn.as }));

import { createJoinRouter } from "./join-route";

const chromePath = findChrome();
const dbMock = {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: "u2", email: "other@example.test" }] }) }) }),
} as unknown as Database;

describe.runIf(!!chromePath)("the invitation page's buttons in a real browser", () => {
  let server: Server;
  let base: string;
  let chrome: Chrome;

  beforeAll(async () => {
    let router: Router | undefined;
    const app = express();
    app.use(cookieParser());
    app.use((req, res, next) => router!(req, res, next));
    app.use((_req, res) => res.status(200).type("html").send("<p>sign-in</p>"));
    server = createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const at = server.address();
    if (typeof at === "string" || at === null) throw new Error("no port");
    base = `http://127.0.0.1:${at.port}`;
    router = createJoinRouter(dbMock, { baseUrl: base });
    chrome = await launchChrome(chromePath!);
  }, 30_000);

  afterAll(async () => {
    await chrome?.close();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it.each([
    ["join, signed out", null, "A"],
    ["sign in with another account", "u2", "B"],
  ])("%s: posts with our Origin and goes on to sign-in", async (_which, as, letter) => {
    signedIn.as = as;
    const pressed = await pressForm(chrome, `${base}/join/${letter.repeat(43)}`, { waitMs: 30_000 });
    expect(pressed).toEqual({ origin: base, status: 303, to: `${base}/auth/google?next=%2Fjoin%2Fresume` });
  }, 90_000);
});
