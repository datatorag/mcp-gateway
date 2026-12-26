/**
 * The home page, read as source: what it loads from another site, and what
 * the site keeps room for above a page.
 *
 * Source and not a render, for the first half: `next/script` puts nothing in
 * a server render outside the framework, so a script tag added to the page
 * would be invisible to a rendered check. Every absence below is asserted
 * beside a string known to be present in the same text, so a check that read
 * the wrong file, or nothing, fails instead of passing.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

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
