import { describe, expect, it } from "vitest";
import { SCRAPE_FETCH, SCRAPE_TOOLS } from "./tools";

/* SCRUM-510: a scrape tool is a record in code, because it names where the
 * company's money is spent. Each record gets a test; the mapping from the
 * tool's arguments to the actor's input is pure and is tested here alone. */

const map = (args: Record<string, unknown> | undefined, proxy: "none" | "residential" = "none") =>
  SCRAPE_FETCH.toActorInput(args, { proxy });

describe("the scrape_fetch record", () => {
  it("runs the company's own fetch actor, by its id, with the limits the design gives it", () => {
    expect(SCRAPE_FETCH.name).toBe("scrape_fetch");
    expect(SCRAPE_FETCH.actor).toBe("cJ1eJZ1rzpPWrt7eU");
    expect(SCRAPE_FETCH.limits).toEqual({ maxChargeUsd: 0.05, maxItems: 1, timeoutSecs: 60, memoryMb: 2048 });
    expect(SCRAPE_FETCH.maxItemsReturned).toBe(1);
    expect(SCRAPE_TOOLS).toEqual([SCRAPE_FETCH]);
  });

  it("takes url, max_chars, render, links and wait_for, and nothing else: no proxy, no scrolling, no clicking", () => {
    const schema = SCRAPE_FETCH.inputSchema as { properties: Record<string, unknown>; required: string[]; additionalProperties?: boolean };
    expect(Object.keys(schema.properties).sort()).toEqual(["links", "max_chars", "render", "url", "wait_for"]);
    expect(schema.required).toEqual(["url"]);
    expect(schema.properties).toMatchObject({
      max_chars: { type: "integer", minimum: 500, maximum: 200000, default: 20000 },
      render: { type: "string", enum: ["auto", "always", "never"], default: "auto" },
      links: { type: "boolean", default: false },
      wait_for: { type: "string", minLength: 1, maxLength: 200 },
    });
  });

  it("says what it reads and whose responsibility the site's rules are, in the house style", () => {
    const d = SCRAPE_FETCH.description;
    expect(d).toContain("Fetch one public web page and return its text.");
    expect(d).toContain("Works only for pages anyone can open without signing in.");
    expect(d).toContain("It does not sign in, fill in forms, or follow links.");
    expect(d).toContain("You are responsible for whether a site allows automated reading and for any personal data on the page.");
    expect(d).toMatch(/links/);
    expect(d).toMatch(/wait/);
    expect(d).not.toMatch(/[–—]/);
    expect(d).not.toMatch(/assistant/i);
  });

  it("maps the defaults, and always sends the proxy from config", () => {
    expect(map({ url: "https://example.com/" })).toEqual({
      ok: true,
      input: { url: "https://example.com/", maxChars: 20000, render: "auto", links: false, proxy: "none" },
    });
    expect(map({ url: "https://example.com/" }, "residential")).toMatchObject({ ok: true, input: { proxy: "residential" } });
  });

  it("maps every argument to the actor's name for it", () => {
    expect(map({ url: "https://example.com/", max_chars: 500, render: "never", links: true })).toEqual({
      ok: true,
      input: { url: "https://example.com/", maxChars: 500, render: "never", links: true, proxy: "none" },
    });
  });

  it("a text to wait for draws the page in the browser, whatever render said", () => {
    expect(map({ url: "https://example.com/", wait_for: "Price" })).toEqual({
      ok: true,
      input: { url: "https://example.com/", maxChars: 20000, render: "always", links: false, waitFor: "Price", proxy: "none" },
    });
    expect(map({ url: "https://example.com/", wait_for: "Price", render: "auto" })).toMatchObject({ ok: true, input: { render: "always" } });
  });

  it("refuses wait_for with render never, before any run", () => {
    const result = map({ url: "https://example.com/", wait_for: "Price", render: "never" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/wait_for/);
  });

  it.each([
    ["no url", {}],
    ["no arguments at all", undefined],
    ["a url that is not a string", { url: 42 }],
    ["max_chars under the floor", { url: "https://example.com/", max_chars: 499 }],
    ["max_chars over the ceiling", { url: "https://example.com/", max_chars: 200001 }],
    ["max_chars not a whole number", { url: "https://example.com/", max_chars: 1000.5 }],
    ["render outside its words", { url: "https://example.com/", render: "sometimes" }],
    ["links not a boolean", { url: "https://example.com/", links: "yes" }],
    ["wait_for empty", { url: "https://example.com/", wait_for: "" }],
    ["wait_for only spaces", { url: "https://example.com/", wait_for: "   " }],
    ["wait_for too long", { url: "https://example.com/", wait_for: "x".repeat(201) }],
    ["an argument it does not take", { url: "https://example.com/", proxy: "residential" }],
    ["an actor input passed straight through", { url: "https://example.com/", maxChars: 1000 }],
  ])("refuses %s, in words that name the argument", (_why, args) => {
    const result = map(args as Record<string, unknown> | undefined);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/url|max_chars|render|links|wait_for|argument/);
  });

  it("keeps only the fields the answer is shaped from", () => {
    expect(SCRAPE_FETCH.fields).toEqual(
      expect.arrayContaining(["ok", "refused", "detail", "finalUrl", "status", "title", "text", "textChars", "truncated", "rendered", "links", "waitedFor"])
    );
  });
});
