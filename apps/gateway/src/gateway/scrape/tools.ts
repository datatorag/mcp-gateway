/**
 * The scrape tools, one record each (SCRUM-510).
 *
 * A record names an actor on the company's Apify account and how much a run
 * of it may cost, so it lives in reviewed code with a test, not in the
 * registry. One generic runner (`run.ts`) reads it: adding a scraper is a new
 * record, not new code. The caller never supplies actor input directly;
 * `toActorInput` is the only way a tool's arguments become one.
 */

export type ScrapeProxy = "none" | "residential";

export type ScrapeLimits = {
  /** Passed as `maxTotalChargeUsd`. */
  maxChargeUsd: number;
  /** Passed as `maxItems`. */
  maxItems: number;
  /** Passed as `timeout`, in seconds. */
  timeoutSecs: number;
  /** Passed as `memory`, in megabytes. */
  memoryMb: number;
};

export type ScrapeToolRecord = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** The actor's id on the company's account, a literal. */
  actor: string;
  /** The tool's arguments as the actor's input, or the words of a refusal.
   * Pure. Server settings the caller never chooses arrive in `server`. */
  toActorInput: (
    args: Record<string, unknown> | undefined,
    server: { proxy: ScrapeProxy }
  ) => { ok: true; input: Record<string, unknown> } | { ok: false; message: string };
  /** The dataset item fields the answer is shaped from. */
  fields: readonly string[];
  maxItemsReturned: number;
  limits: ScrapeLimits;
};

const FETCH_ARGS = new Set(["url", "max_chars", "render", "links", "wait_for"]);
const RENDER_MODES = ["auto", "always", "never"] as const;

/** One page in, its text out, on the fetch actor (version 0.5 or later for
 * `links` and `waitFor`). */
export const SCRAPE_FETCH: ScrapeToolRecord = {
  name: "scrape_fetch",
  title: "Fetch a public web page",
  description:
    "Fetch one public web page and return its text. Works only for pages anyone can open without signing in. It does not sign in, fill in forms, or follow links. It can also return the page's links, and it can wait for a given text to appear before reading a page that draws itself slowly. The answer gives the page's title, final address, status, and text, cut at max_chars, with the links after the text when asked for. A page that takes longer than about 20 seconds answers with a handle instead; pass it to scrape_result for the page. You are responsible for whether a site allows automated reading and for any personal data on the page.",
  inputSchema: {
    type: "object" as const,
    properties: {
      url: {
        type: "string",
        description: "The page's public http or https address. No sign-in pages, private or internal addresses, or ports other than 80 and 443.",
      },
      max_chars: {
        type: "integer",
        minimum: 500,
        maximum: 200000,
        default: 20000,
        description: "The most characters of the page's text to return. Optional; 20000 by default.",
      },
      render: {
        type: "string",
        enum: [...RENDER_MODES],
        default: "auto",
        description:
          "auto: draw the page in a browser only when the plain page comes back nearly empty of text. always: every time. never: plain fetch only. Optional; auto by default.",
      },
      links: {
        type: "boolean",
        default: false,
        description: "Also return the page's links, made absolute, each once, in page order, at most 100. Optional; false by default.",
      },
      wait_for: {
        type: "string",
        minLength: 1,
        maxLength: 200,
        description:
          "A text to wait for: the page is drawn in a browser and read once this text appears, or as it stands when it does not appear in time. Optional. Cannot be used with render never.",
      },
    },
    required: ["url"],
  },
  actor: "cJ1eJZ1rzpPWrt7eU",
  toActorInput(args, server) {
    const a = args ?? {};
    const unknown = Object.keys(a).filter((k) => !FETCH_ARGS.has(k));
    if (unknown.length > 0) {
      return { ok: false, message: `scrape_fetch: unknown argument ${unknown.join(", ")}. It takes url, max_chars, render, links, and wait_for.` };
    }
    if (typeof a.url !== "string" || a.url.trim() === "") {
      return { ok: false, message: "scrape_fetch: url is required and must be a string." };
    }
    const maxChars = a.max_chars ?? 20000;
    if (typeof maxChars !== "number" || !Number.isInteger(maxChars) || maxChars < 500 || maxChars > 200000) {
      return { ok: false, message: "scrape_fetch: max_chars must be a whole number from 500 to 200000." };
    }
    const render = a.render ?? "auto";
    if (typeof render !== "string" || !(RENDER_MODES as readonly string[]).includes(render)) {
      return { ok: false, message: "scrape_fetch: render must be auto, always, or never." };
    }
    const links = a.links ?? false;
    if (typeof links !== "boolean") {
      return { ok: false, message: "scrape_fetch: links must be true or false." };
    }
    let waitFor: string | undefined;
    if (a.wait_for !== undefined) {
      if (typeof a.wait_for !== "string" || a.wait_for.trim() === "" || a.wait_for.length > 200) {
        return { ok: false, message: "scrape_fetch: wait_for must be a text of 1 to 200 characters." };
      }
      if (render === "never") {
        return { ok: false, message: "scrape_fetch: wait_for needs the page drawn in a browser, so it cannot be used with render never." };
      }
      waitFor = a.wait_for.trim();
    }
    return {
      ok: true,
      input: {
        url: a.url.trim(),
        maxChars,
        render: waitFor ? "always" : render,
        links,
        ...(waitFor ? { waitFor } : {}),
        proxy: server.proxy,
      },
    };
  },
  fields: [
    "ok",
    "refused",
    "detail",
    "finalUrl",
    "status",
    "redirects",
    "contentType",
    "title",
    "description",
    "canonical",
    "lang",
    "rendered",
    "textChars",
    "truncated",
    "waitedFor",
    "text",
    "links",
  ],
  maxItemsReturned: 1,
  limits: { maxChargeUsd: 0.05, maxItems: 1, timeoutSecs: 60, memoryMb: 2048 },
};

export const SCRAPE_TOOLS: readonly ScrapeToolRecord[] = [SCRAPE_FETCH];
