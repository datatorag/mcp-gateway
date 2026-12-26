// @vitest-environment jsdom

/**
 * The home page: what it loads from another site and what the site keeps
 * room for above a page (read as source), and the order of its first view
 * (read from a server render).
 *
 * Source and not a render, for the first half: `next/script` puts nothing in
 * a server render outside the framework, so a script tag added to the page
 * would be invisible to a rendered check. Every absence below is asserted
 * beside a string known to be present in the same text, so a check that read
 * the wrong file, or nothing, fails instead of passing.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";

// The database does not answer: the page renders without its tool count, and
// nothing here needs one.
vi.mock("@/lib/db", () => ({
  db: {
    select: () => {
      throw new Error("no database in this test");
    },
  },
}));
const session = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("@/lib/session", () => ({ getSessionUserId: async () => session.userId }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/navbar", () => ({ Navbar: () => null }));

import HomePage from "./page";
import { HERO_HEADLINE } from "@/components/home-hero";
import { DEMO_DISCLOSURE } from "@/components/demo/demo-bento";
import { DEMO_WINDOWS } from "@/components/demo/demo-layout";
import { DEMO_SCRIPTS } from "@/components/demo/demo-scripts";
import { NO_ACCOUNT_FIRST } from "@/lib/mcp-clients";

const APP = import.meta.dirname;
const SRC = join(APP, "..");
const read = (rel: string) => readFileSync(join(APP, rel), "utf8");

/** Source with comments removed: a rule is about the code, and prose that
 * explains a rule may name what the rule forbids. Whole-line comments go
 * first, because one of them can hold the two characters that open a block
 * comment (a path ending in a star), and the block rule would then eat code
 * up to the next real comment's end. */
function code(source: string): string {
  return source.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walk(path);
    return /\.(ts|tsx|css)$/.test(name) ? [path] : [];
  });
}

/** Every source file the site ships, tests left out: a test may stand in for
 * something the product does not do. */
const shipped = walk(SRC)
  .filter((path) => !/\.test\.tsx?$/.test(path) && !path.includes("/test-utils/"))
  .map((path) => ({ path: relative(SRC, path), text: code(readFileSync(path, "utf8")) }));
const filesWith = (pattern: RegExp) => shipped.filter((f) => pattern.test(f.text)).map((f) => f.path);

beforeAll(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("the home page loads nothing from another site", () => {
  const page = code(read("page.tsx"));

  it("is the page: the hero, the navbar, and the footer are in the text the checks below read", () => {
    expect(page).toContain("<HomeHero");
    expect(page).toContain("<Navbar />");
    expect(page).toContain("<footer");
  });

  it("renders no script of its own and no frame", () => {
    // Booleans, so a failure prints the rule and not the page.
    expect(/next\/script/.test(page), "the page imports next/script").toBe(false);
    expect(/<Script\b|<script\b|<iframe\b/.test(page), "the page renders a script or a frame").toBe(false);
  });

  it("names no script on another site anywhere in the app, beyond the ones the root layout loads", () => {
    // The walk reads real files: the Ads tag's host is in the one module that loads it.
    expect(filesWith(/googletagmanager\.com/)).toEqual(["components/google-ads.tsx"]);
    // Built at run time so this file is not a match for its own search.
    const bar = new RegExp(["startup", "bar"].join(""), "i");
    expect(filesWith(bar)).toEqual([]);
    expect(bar.test(code(readFileSync(join(SRC, "../next.config.ts"), "utf8"))), "next.config.ts names it").toBe(false);
    // A `.js` file fetched by address from another site is a script tag by another name.
    const remoteScripts = shipped.filter((f) => /["'`]https?:\/\/[^"'`\s]+\.js["'`?]/.test(f.text)).map((f) => f.path);
    expect(remoteScripts).toEqual([]);
  });
});

describe("nothing is injected above a page, and nothing keeps room for it", () => {
  it("no module moves the page or the navbar down from script", () => {
    // The walk sees the one module that watches the body for what sits above the dashboard.
    expect(filesWith(/document\.body/)).toContain("lib/use-fit-below-top-chrome.ts");
    expect(filesWith(/body\.style\.paddingTop|scrollPaddingTop|querySelector[^)]*header\.fixed/)).toEqual([]);
  });

  it("the stylesheet sizes no frame, and still clips the document sideways", () => {
    const css = code(read("globals.css"));
    expect(/html\s*\{\s*overflow-x:\s*clip;\s*\}/.test(css), "html no longer clips sideways").toBe(true);
    expect(/iframe/.test(css), "a rule sizes a frame").toBe(false);
  });
});

async function renderHome(userId: string | null): Promise<Document> {
  session.userId = userId;
  const html = renderToStaticMarkup(await HomePage());
  return new DOMParser().parseFromString(html, "text/html");
}

/** Document order: whether `a` comes before `b`. */
const before = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

describe.each([
  ["signed out", null],
  ["signed in", "user-1"],
])("the first view, %s", (_name, userId) => {
  let doc: Document;
  beforeAll(async () => {
    doc = await renderHome(userId);
  });

  const heroDemo = () => doc.querySelector("[data-hero-demo]")!;
  /** Every demo window's header on the page: the small-caps line directly above a fixed-height frame. */
  const windowHeaders = () =>
    [...doc.querySelectorAll("main .uppercase")]
      .filter((el) => /^h-\[\d+px\] /.test(el.nextElementSibling?.className ?? ""))
      .map((el) => el.textContent);

  it("keeps the headline, and has one h1", () => {
    const h1s = [...doc.querySelectorAll("h1")];
    expect(h1s).toHaveLength(1);
    expect([...h1s[0].querySelectorAll(":scope > span")].map((el) => el.textContent)).toEqual([...HERO_HEADLINE]);
  });

  it("leads with the add-to-your-agent button, then Get Started, then Talk to Us, all before the demo", () => {
    const actions = [...doc.querySelectorAll<HTMLAnchorElement>("[data-hero-actions] a")];
    expect(actions.map((a) => a.textContent)).toEqual(["Add DataToRAG to your agent", "Get Started", "Talk to Us"]);
    // Get Started starts Google sign-in for a visitor who is signed out, and
    // opens the dashboard for one who is signed in.
    const getStarted = userId === null ? "/auth/google" : "/dashboard";
    expect(actions.map((a) => a.getAttribute("href"))).toEqual(["#add-to-your-agent", getStarted, "/contact"]);
    expect(before(doc.querySelector("h1")!, actions[0])).toBe(true);
    expect(before(actions[2], heroDemo())).toBe(true);
  });

  it("starts sign-in from its links only for a visitor who is signed out: signed in, each of them opens the dashboard", () => {
    const links = [...doc.querySelectorAll<HTMLAnchorElement>("a[href]")];
    const startsSignIn = links.filter((a) => a.getAttribute("href")!.startsWith("/auth/"));
    const toDashboard = links.filter((a) => a.getAttribute("href") === "/dashboard");
    // The page rendered its links either way, so an empty list below is of these links.
    expect(links.length).toBeGreaterThan(20);
    const labels = (list: HTMLAnchorElement[]) => new Set(list.map((a) => a.textContent!.trim()));
    if (userId === null) {
      // The hero, each demo window's prompt link, the demo section's own link, and the closing section.
      expect(labels(startsSignIn)).toEqual(
        new Set(["Get Started", "Sign in to run your own prompt", "Try it on your own files.", "Start Free"])
      );
      expect(new Set(startsSignIn.map((a) => a.getAttribute("href")))).toEqual(new Set(["/auth/google"]));
      expect(toDashboard).toEqual([]);
    } else {
      expect(startsSignIn).toEqual([]);
      // The same places, each to the dashboard.
      expect(labels(toDashboard)).toEqual(
        new Set(["Get Started", "Open the Agent to run your own prompt", "Try it on your own files.", "Start Free"])
      );
    }
  });

  it("points the first button at the block on this page, mounted once, where its clicks are counted as the home page's", () => {
    const first = doc.querySelector<HTMLAnchorElement>("[data-hero-actions] a")!;
    const target = doc.querySelector(first.getAttribute("href")!)!;
    const blocks = [...doc.querySelectorAll("[data-add-to-agent]")];
    // Once: the block reports being shown once per page view, and a second mount would report it twice.
    expect(blocks).toHaveLength(1);
    expect(target.contains(blocks[0])).toBe(true);
    // The placement and the layout its events have always carried from this page.
    expect(blocks[0].getAttribute("data-add-to-agent")).toBe("site_home");
    expect(blocks[0].getAttribute("data-layout")).toBe("full");
    expect(blocks[0].querySelector('[data-action="copy"]')).not.toBeNull();
    // It keeps its place on the page: after the comparison, before the demo grid.
    const comparison = [...doc.querySelectorAll("h2")].find((h) => h.textContent!.includes("built-in connectors"))!;
    expect(before(comparison, blocks[0])).toBe(true);
    expect(before(blocks[0], doc.querySelector("#playground")!)).toBe(true);
  });

  it(`says "no account needed first" beside the buttons and in the block only to a visitor who is signed out`, () => {
    // The hero rendered either way, so an absence below is of the sentence.
    expect(doc.querySelectorAll("[data-hero-actions] a")).toHaveLength(3);
    const inHero = doc.querySelector("[data-hero-actions] + p")!.textContent === NO_ACCOUNT_FIRST;
    const inBlock = doc.querySelector("[data-add-to-agent] [data-signed-out]")?.textContent === NO_ACCOUNT_FIRST;
    expect([inHero, inBlock]).toEqual(userId === null ? [true, true] : [false, false]);
    // Nothing is rendered in the place kept for a line beside the ask.
    expect(doc.querySelector("[data-hero-note]")).toBeNull();
  });

  it("sets the two-account demo directly after the headline and the ask, before anything else", () => {
    const hero = doc.querySelector("h1")!.parentElement!;
    // Nothing between the hero and the demo: the demo is the hero's next sibling.
    expect(hero.nextElementSibling).toBe(heroDemo());
    // And it is the script a visitor is promised: the search across a work and a personal account.
    const id = heroDemo().getAttribute("data-hero-demo")!;
    const script = DEMO_SCRIPTS.find((s) => s.id === id)!;
    expect(script.steps[0]).toMatchObject({ kind: "user", text: "Find every Northwind invoice I've got, work and personal." });
    expect(heroDemo().querySelector(".uppercase")!.textContent).toBe(DEMO_WINDOWS[id].service);
    // The "Trusted by" row and the comparison come after it.
    const trusted = [...doc.querySelectorAll("p")].find((p) => p.textContent === "Trusted by")!;
    const comparison = [...doc.querySelectorAll("h2")].find((h) => h.textContent!.includes("built-in connectors"))!;
    expect(before(heroDemo(), trusted)).toBe(true);
    expect(before(trusted, comparison)).toBe(true);
  });

  it("reserves the demo's height before the playback loads, so nothing under it moves", () => {
    const id = heroDemo().getAttribute("data-hero-demo")!;
    const header = heroDemo().querySelector(".uppercase")!;
    const frame = header.nextElementSibling!;
    // The frame is in the server's HTML, empty, at the height the layout module measured for this script.
    expect(frame.className).toBe(DEMO_WINDOWS[id].frame);
    expect(frame.className).toMatch(/^h-\[\d+px\] sm:h-\[\d+px\] lg:h-\[\d+px\]$/);
    expect(frame.children).toHaveLength(0);
  });

  it("says the demo is a scripted replay, in the demo's own caption", () => {
    const caption = heroDemo().querySelector("figure figcaption")!;
    expect(caption.textContent).toBe(DEMO_DISCLOSURE);
    // Nothing a visitor could type into, here or anywhere in the first section.
    expect(heroDemo().querySelector("input, textarea")).toBeNull();
  });

  it("shows that demo once: the grid below has the other scripts, each with its caption", () => {
    const id = heroDemo().getAttribute("data-hero-demo")!;
    const others = DEMO_SCRIPTS.filter((s) => s.id !== id).map((s) => DEMO_WINDOWS[s.id].service);
    expect(windowHeaders()).toEqual([DEMO_WINDOWS[id].service, ...others]);
    expect(doc.querySelectorAll("#playground [data-demo-disclosure]")).toHaveLength(others.length);
    expect(doc.querySelector("#playground")!.textContent).not.toContain(DEMO_WINDOWS[id].service);
  });
});
