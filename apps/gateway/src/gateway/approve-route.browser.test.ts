/**
 * The approval page's button, pressed in a real Chrome: the route refuses a
 * POST that is not from our own page, and only a browser shows what the page
 * really makes one send (see `connect-link-route.browser.test.ts`).
 *
 * Skips where no Chrome is installed.
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import cookieParser from "cookie-parser";
import express from "express";
import { afterAll, beforeAll, expect, it, describe, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { findChrome, launchChrome, type Chrome } from "../test-utils/headless-chrome";
import { pressForm } from "../test-utils/press-form";

vi.mock("../lib/web-session", () => ({ liveWebSessionUserId: async () => "ada" }));

import { createApproveRouter } from "./approve-route";
import { askOrGo, resetHeldCalls } from "./held-calls";

const chromePath = findChrome();

describe.runIf(!!chromePath)("the approval page in a real browser", () => {
  let server: Server;
  let base: string;
  let chrome: Chrome;
  const onAnswer = vi.fn();

  beforeAll(async () => {
    const app = express();
    app.use(cookieParser());
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    app.use(createApproveRouter({} as Database, { baseUrl: base, onAnswer }));
    chrome = await launchChrome(chromePath!);
  }, 30_000);
  afterAll(async () => {
    resetHeldCalls();
    await chrome?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("posts with our Origin, and the first button on it is the no", async () => {
    const asked = askOrGo({ userId: "ada", key: "k", view: () => ({ tool: "gws-mcp__gmail_send", account: null, client: null, lines: [] }) });
    if (asked.kind !== "waiting") throw new Error("not waiting");
    expect(await pressForm(chrome, `${base}/approve/${asked.token}`, { waitMs: 30_000 })).toEqual({ origin: base, status: 200, to: null });
    expect(onAnswer.mock.calls).toEqual([["ada", { tool: "gws-mcp__gmail_send", approved: false }]]);
  }, 90_000);
});
