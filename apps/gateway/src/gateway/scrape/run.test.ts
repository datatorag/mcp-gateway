import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { scrapeRuns, type Database } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "@/test-utils/db";

const sendSlack = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/slack", () => ({ sendSlack: (...args: unknown[]) => sendSlack(...args) }));

import { hostHash, resetCeilingAlertForTests, runScrapeTool, scrapeConfig, scrapeResult, type ScrapeConfig } from "./run";
import { SCRAPE_FETCH } from "./tools";
import { UPSTREAM_MAX_RESPONSE_CHARS } from "../upstream-call";
import { PLUGIN_ERROR_META_KEY } from "../usage/classify";

/* SCRUM-510: one call of a scrape tool, end to end against a real Postgres
 * for scrape_runs and a stubbed fetch for Apify, which is never called for
 * real. What is pinned: a finished run answers its page; a run still going
 * answers a handle at once and is never started twice; the actor's refusal
 * item is a plain refusal; the address guard and the limits refuse before
 * any request; and neither the token nor the address reaches a log line. */

const TOKEN = "fake-scrape-token-for-tests";
const KEY = "k".repeat(64);
const PAGE = "https://pages.example.org/some/private-looking-path?q=needle";

const config = (over: Partial<ScrapeConfig> = {}): ScrapeConfig => ({
  token: TOKEN,
  hashKey: KEY,
  ceilingUsd: 25,
  proxy: "none",
  ownHosts: ["gateway.example.com"],
  ...over,
});

type Call = { url: URL; method: string; headers: Record<string, string>; body: unknown };
let calls: Call[] = [];
let answers: Array<() => Response | Promise<Response>> = [];

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const run = (id: string, status: string, usageTotalUsd: number | null = 0.0003) => json(201, { data: { id, status, usageTotalUsd } });

/* The item shapes are the actor's as measured (version 0.5, build 0.5.1),
 * with the address and the text replaced. ITEM is a plain fetch with no
 * options: the base keys only, none of the browser's, waitedFor or links. */
const ITEM = {
  ok: true,
  url: PAGE,
  finalUrl: PAGE,
  status: 200,
  redirects: 0,
  proxy: "none",
  contentType: "text/html",
  bytes: 48211,
  cutAtByteLimit: false,
  rendered: false,
  title: "A page",
  description: "What the page is.",
  canonical: PAGE,
  lang: "en",
  text: "The text of the page.",
  textChars: 22,
  truncated: false,
  ms: 4712,
  fetchedAt: "2026-11-28T20:00:00.000Z",
};

/** Drawn in the browser with links and a waitFor that matched. A link's
 * text can be empty. */
const DRAWN_ITEM = {
  ...ITEM,
  rendered: true,
  browserRequests: 23,
  browserBlocked: 4,
  plainTextChars: 22,
  waitedFor: { found: true, ms: 1840 },
  links: [
    { url: "https://pages.example.org/first", text: "First link" },
    { url: "https://pages.example.org/bare", text: "" },
    { url: "https://pages.example.org/last", text: "Last link" },
  ],
  ms: 11204,
};

/** Drawn in the browser, waited for a text that never appeared: no links
 * key, because none were asked for. */
const NEVER_FOUND_ITEM = {
  ...ITEM,
  rendered: true,
  browserRequests: 19,
  browserBlocked: 3,
  plainTextChars: 22,
  waitedFor: { found: false, ms: 25001 },
  ms: 35120,
};

const docker = isDockerAvailable();

describe.skipIf(!docker)("a scrape, end to end (real Postgres, stubbed Apify)", () => {
  let db: Database;
  let userId: string;
  let otherUser: string;
  let logged: string[];

  beforeAll(async () => {
    db = await getTestDb();
    userId = await insertTestUser(db);
    otherUser = await insertTestUser(db);
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  beforeEach(async () => {
    await db.delete(scrapeRuns);
    calls = [];
    answers = [];
    logged = [];
    sendSlack.mockClear();
    resetCeilingAlertForTests();
    vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({
        url,
        method: init?.method ?? "GET",
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const next = answers.shift();
      if (!next) throw new Error("unexpected request");
      return next();
    });
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
      });
    }
  });

  afterEach(() => {
    // Whatever the case did, nothing it printed carries the token or the
    // address, the host or the path.
    for (const line of logged) {
      expect(line).not.toContain(TOKEN);
      expect(line).not.toContain("pages.example.org");
      expect(line).not.toContain("private-looking-path");
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const fetchPage = (args: Record<string, unknown> = { url: PAGE }, over: Partial<ScrapeConfig> = {}) =>
    runScrapeTool(SCRAPE_FETCH, args, { db, userId, config: config(over) });
  const rows = () => db.select().from(scrapeRuns);
  const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("\n");

  it("a run that finishes in the wait answers the page, and records who ran which run and what it cost", async () => {
    answers.push(() => run("run-1", "SUCCEEDED", 0.00031), () => json(200, [ITEM]));
    const result = await fetchPage({ url: PAGE, links: true });

    expect(result.isError ?? false).toBe(false);
    expect(text(result)).toContain("The text of the page.");
    expect(text(result)).toContain('"title":"A page"');

    // One start, then the items: never a second start.
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "POST /v2/actors/cJ1eJZ1rzpPWrt7eU/runs",
      "GET /v2/actor-runs/run-1/dataset/items",
    ]);
    const start = calls[0]!;
    expect(start.url.origin).toBe("https://api.apify.com");
    expect(start.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(Object.fromEntries(start.url.searchParams)).toEqual({
      waitForFinish: "20",
      timeout: "60",
      memory: "2048",
      maxItems: "1",
      maxTotalChargeUsd: "0.05",
    });
    // The token is a header, never in an address.
    for (const c of calls) expect(c.url.href).not.toContain(TOKEN);
    expect(start.body).toEqual({ url: PAGE, maxChars: 20000, render: "auto", links: true, proxy: "none" });
    expect(calls[1]!.url.searchParams.get("limit")).toBe("1");

    const [row] = await rows();
    expect(row).toMatchObject({ userId, toolName: "scrape_fetch", apifyRunId: "run-1", outcome: "succeeded", costUsd: "0.000310" });
    expect(row!.endedAt).not.toBeNull();
    expect(row!.hostHash).toBe(hostHash(KEY, "pages.example.org"));
    // Nothing of the address is stored.
    expect(JSON.stringify(row)).not.toContain("pages.example.org");
    expect(JSON.stringify(row)).not.toContain("private-looking-path");
  });

  it("sends the proxy from config, never from the caller", async () => {
    answers.push(() => run("run-p", "SUCCEEDED"), () => json(200, [ITEM]));
    await fetchPage({ url: PAGE }, { proxy: "residential" });
    expect(calls[0]!.body).toMatchObject({ proxy: "residential" });
  });

  it("puts the links after the text, an empty link text as the address alone, and counts them toward the size cap", async () => {
    answers.push(() => run("run-l", "SUCCEEDED"), () => json(200, [DRAWN_ITEM]));
    const body = text(await fetchPage({ url: PAGE, links: true, wait_for: "A page" }));
    expect(body.indexOf("The text of the page.")).toBeLessThan(body.indexOf("First link"));
    expect(body.indexOf("First link")).toBeLessThan(body.indexOf("Last link"));
    expect(body).toContain("First link https://pages.example.org/first");
    expect(body).toMatch(/\nhttps:\/\/pages\.example\.org\/bare\n/);
    expect(body).not.toMatch(/did not appear/);
    // The browser's own counters are not the caller's business.
    expect(body).not.toContain("browserRequests");

    const long = "x".repeat(UPSTREAM_MAX_RESPONSE_CHARS);
    answers.push(() => run("run-big", "SUCCEEDED"), () => json(200, [{ ...DRAWN_ITEM, text: long }]));
    const capped = text(await fetchPage({ url: PAGE, links: true }));
    expect(capped.length).toBeLessThanOrEqual(UPSTREAM_MAX_RESPONSE_CHARS + 100);
    expect(capped).toContain("[truncated");
    expect(capped).not.toContain("First link");
  });

  it("says \"Links: none\" when links were asked for and the page has none", async () => {
    answers.push(() => run("run-nolinks", "SUCCEEDED"), () => json(200, [{ ...ITEM, links: [] }]));
    const body = text(await fetchPage({ url: PAGE, links: true }));
    expect(body).toContain("The text of the page.");
    expect(body).toMatch(/\n\nLinks: none$/);
  });

  it("answers a plain fetch's item, which has none of the optional keys", async () => {
    answers.push(() => run("run-plain", "SUCCEEDED"), () => json(200, [ITEM]));
    const result = await fetchPage();
    expect(result.isError ?? false).toBe(false);
    const body = text(result);
    expect(body).toContain("The text of the page.");
    expect(body).not.toContain("Links:");
    expect(body).not.toMatch(/did not appear/);
  });

  it("a wait for a text that never appears outlasts the short wait: a handle, then scrape_result answers the page with the sentence", async () => {
    answers.push(() => run("run-nf", "RUNNING", null));
    const first = await fetchPage({ url: PAGE, wait_for: "Never on this page" });
    expect(first.isError ?? false).toBe(false);
    const { handle, status } = JSON.parse(text(first));
    expect(status).toBe("running");
    expect(calls[0]!.body).toMatchObject({ render: "always", waitFor: "Never on this page" });

    answers.push(() => run("run-nf", "SUCCEEDED", 0.0021), () => json(200, [NEVER_FOUND_ITEM]));
    const done = await scrapeResult({ handle }, { db, userId, config: config() });
    expect(done.isError ?? false).toBe(false);
    const body = text(done);
    expect(body).toMatch(/^The text to wait for did not appear in time, so the page was read as it stood\./);
    expect(body).toContain("The text of the page.");
    expect(body).not.toContain("Links:");
    const [row] = await rows();
    expect(row).toMatchObject({ outcome: "succeeded", costUsd: "0.002100" });
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("a run still going after the wait answers at once with a handle, and starts nothing more", async () => {
    answers.push(() => run("run-2", "RUNNING", null));
    const result = await fetchPage();
    expect(result.isError ?? false).toBe(false);
    const answer = JSON.parse(text(result));
    expect(answer).toMatchObject({ status: "running" });
    expect(calls).toHaveLength(1);

    const [row] = await rows();
    expect(answer.handle).toBe(row!.id);
    // Apify's run id is ours to keep, not the caller's.
    expect(text(result)).not.toContain("run-2");
    expect(row).toMatchObject({ apifyRunId: "run-2", outcome: null, endedAt: null });

    // Still going when asked.
    answers.push(() => run("run-2", "RUNNING", null));
    const pending = await scrapeResult({ handle: answer.handle }, { db, userId, config: config() });
    expect(JSON.parse(text(pending))).toMatchObject({ status: "running", handle: answer.handle });

    // Finished when asked again.
    answers.push(() => run("run-2", "SUCCEEDED", 0.0004), () => json(200, [ITEM]));
    const done = await scrapeResult({ handle: answer.handle }, { db, userId, config: config() });
    expect(text(done)).toContain("The text of the page.");
    const [after] = await rows();
    expect(after).toMatchObject({ outcome: "succeeded", costUsd: "0.000400" });
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("scrape_result reads only runs the caller started", async () => {
    answers.push(() => run("run-3", "RUNNING", null));
    const { handle } = JSON.parse(text(await fetchPage()));
    const before = calls.length;
    const other = await scrapeResult({ handle }, { db, userId: otherUser, config: config() });
    expect(other.isError).toBe(true);
    expect(text(other)).toMatch(/No scrape of yours/);
    expect(calls).toHaveLength(before);
  });

  it("scrape_result refuses a missing or malformed handle in validation words", async () => {
    for (const args of [{}, { handle: "" }, { handle: "not-a-uuid" }, { handle: 5 }]) {
      const r = await scrapeResult(args, { db, userId, config: config() });
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(/handle is required|handle/);
    }
    expect(calls).toHaveLength(0);
  });

  it("the actor's refusal item is a plain refusal in the actor's words, not our failure", async () => {
    answers.push(
      () => run("run-4", "SUCCEEDED"),
      () => json(200, [{ ok: false, url: PAGE, refused: "not-a-public-address", detail: null }])
    );
    const result = await fetchPage();
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/not a public web address/);
    expect(text(result)).toContain("not-a-public-address");
    expect(text(result)).not.toContain("pages.example.org");
    // A refusal is the request's own: no failure marker, so it reads as the
    // user's error like a plugin's refusal does.
    expect(result._meta).toBeUndefined();
    const [row] = await rows();
    expect(row).toMatchObject({ outcome: "refused" });
  });

  it("a page the site answered with an error status says the status", async () => {
    answers.push(() => run("run-5", "SUCCEEDED"), () => json(200, [{ ...ITEM, ok: false, status: 403 }]));
    const result = await fetchPage();
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/HTTP 403/);
  });

  it("a text that never appeared is said plainly, and the page is still answered", async () => {
    answers.push(() => run("run-6", "SUCCEEDED"), () => json(200, [NEVER_FOUND_ITEM]));
    const result = await fetchPage({ url: PAGE, wait_for: "Price" });
    expect(result.isError ?? false).toBe(false);
    expect(text(result)).toMatch(/did not appear/);
    expect(text(result)).toContain("The text of the page.");
    expect(calls[0]!.body).toMatchObject({ render: "always", waitFor: "Price" });
  });

  it("the address guard refuses before any request and records nothing", async () => {
    const result = await fetchPage({ url: "http://169.254.169.254/latest/meta-data/" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("not-a-public-address");
    expect(text(result)).not.toContain("169.254");
    expect(calls).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
  });

  it("refuses wait_for with render never before any request", async () => {
    const result = await fetchPage({ url: PAGE, wait_for: "x", render: "never" });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("a limit refuses before any request and says when to try again", async () => {
    for (let i = 0; i < 5; i += 1) {
      await db.insert(scrapeRuns).values({ userId, toolName: "scrape_fetch", hostHash: "h", outcome: "succeeded", costUsd: "0" });
    }
    const result = await fetchPage();
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/last minute.*Try again after/);
    expect(calls).toHaveLength(0);
  });

  it("the service's ceiling refuses every user, is not their error, and is said once in Slack a day", async () => {
    await db.insert(scrapeRuns).values({ userId: otherUser, toolName: "scrape_fetch", hostHash: "h", outcome: "succeeded", costUsd: "30" });
    const first = await fetchPage();
    const second = await fetchPage();
    for (const r of [first, second]) {
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(/whole service.*midnight UTC/);
      expect(r._meta?.[PLUGIN_ERROR_META_KEY]).toMatchObject({ kind: "transient" });
    }
    expect(calls).toHaveLength(0);
    expect(sendSlack).toHaveBeenCalledTimes(1);
    expect(sendSlack).toHaveBeenCalledWith("alerts", expect.objectContaining({ text: expect.stringMatching(/ceiling/) }));
  });

  it("Apify's account limit is told apart from ours, is not retried, and is not the user's error", async () => {
    answers.push(() => json(402, { error: { type: "monthly-usage-limit", message: "x" } }));
    const result = await fetchPage();
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/Apify/);
    expect(text(result)).toMatch(/monthly/);
    expect(text(result)).not.toMatch(/whole service/);
    expect(result._meta?.[PLUGIN_ERROR_META_KEY]).toMatchObject({ kind: "transient" });
    expect(calls).toHaveLength(1);
    const [row] = await rows();
    expect(row).toMatchObject({ outcome: "start-failed", apifyRunId: null, costUsd: "0.000000" });
  });

  it.each([
    ["a server error", () => json(500, {}), "server", "0.000000"],
    ["no answer", () => Promise.reject(new TypeError("fetch failed")), "unreachable", null],
  ])("%s from Apify is answered as ours, once, with nothing retried", async (_why, answer, _kind, cost) => {
    answers.push(answer);
    const result = await fetchPage();
    expect(result.isError).toBe(true);
    expect(result._meta?.[PLUGIN_ERROR_META_KEY]).toBeDefined();
    expect(calls).toHaveLength(1);
    // A start that may have reached Apify is counted at its maximum, so the
    // ceiling never under-counts a run we could not see.
    const [row] = await rows();
    expect(row!.costUsd).toBe(cost);
  });

  it("a run that failed on Apify is answered as ours", async () => {
    answers.push(() => run("run-7", "FAILED"));
    const result = await fetchPage();
    expect(result.isError).toBe(true);
    expect(result._meta?.[PLUGIN_ERROR_META_KEY]).toBeDefined();
    expect(calls).toHaveLength(1);
    const [row] = await rows();
    expect(row).toMatchObject({ outcome: "failed" });
  });

  it("keeps the run's row when the items cannot be read, and scrape_result reads them later", async () => {
    answers.push(() => run("run-8", "SUCCEEDED"), () => json(503, {}));
    const result = await fetchPage();
    expect(result.isError).toBe(true);
    const handle = JSON.parse(text(result).split("\n").pop()!).handle as string;
    const [row] = await db.select().from(scrapeRuns).where(eq(scrapeRuns.id, handle));
    expect(row).toMatchObject({ outcome: "succeeded", apifyRunId: "run-8" });
    answers.push(() => json(200, [ITEM]));
    expect(text(await scrapeResult({ handle }, { db, userId, config: config() }))).toContain("The text of the page.");
    // Reading an ended run again changes nothing about how it ended.
    const [after] = await db.select().from(scrapeRuns).where(eq(scrapeRuns.id, handle));
    expect(after).toEqual(row);
  });
});

describe("scrapeConfig: nothing half on", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is null without the token", () => {
    vi.stubEnv("APIFY_API_TOKEN", "");
    vi.stubEnv("SCRAPE_HOST_HASH_KEY", KEY);
    expect(scrapeConfig()).toBeNull();
  });

  it("is null without the host hash key", () => {
    vi.stubEnv("APIFY_API_TOKEN", TOKEN);
    vi.stubEnv("SCRAPE_HOST_HASH_KEY", "");
    expect(scrapeConfig()).toBeNull();
  });

  it("is null, and says nothing of the value, when the key is too short to be one", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubEnv("APIFY_API_TOKEN", TOKEN);
    vi.stubEnv("SCRAPE_HOST_HASH_KEY", "short-key-value");
    expect(scrapeConfig()).toBeNull();
    for (const call of warn.mock.calls) expect(call.join(" ")).not.toContain("short-key-value");
    warn.mockRestore();
  });

  it("carries both, the ceiling, the proxy, and the gateway's own hosts when both are set", () => {
    vi.stubEnv("APIFY_API_TOKEN", TOKEN);
    vi.stubEnv("SCRAPE_HOST_HASH_KEY", KEY);
    vi.stubEnv("SCRAPE_DAILY_CEILING_USD", "10");
    vi.stubEnv("SCRAPE_FETCH_PROXY", "residential");
    vi.stubEnv("GATEWAY_BASE_URL", "https://gateway.example.com");
    vi.stubEnv("PUBLIC_APP_URL", "https://app.example.net");
    expect(scrapeConfig()).toEqual({
      token: TOKEN,
      hashKey: KEY,
      ceilingUsd: 10,
      proxy: "residential",
      ownHosts: ["gateway.example.com", "app.example.net"],
    });
  });

  it("hashes a host under the key, the same host to the same value, and not the name", () => {
    const a = hostHash(KEY, "example.com");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(hostHash(KEY, "example.com")).toBe(a);
    expect(hostHash(KEY, "example.org")).not.toBe(a);
    expect(hostHash("j".repeat(64), "example.com")).not.toBe(a);
  });
});
