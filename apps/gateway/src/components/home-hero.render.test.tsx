// @vitest-environment jsdom

/**
 * The home page's hero as the server sends it: the heading and the ask, and
 * the "Trusted by" row. What follows the hero on the page (the demo) is in
 * `app/page.test.tsx`.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ADD_TO_AGENT_ANCHOR, HERO_HEADLINE, HERO_SUBTITLE, HomeHero } from "./home-hero";
import { TrustedBy } from "./trusted-by";
import { NO_ACCOUNT_FIRST } from "@/lib/mcp-clients";
import { TRUSTED_BY } from "@/lib/trusted-by";

const PUBLIC_DIR = join(import.meta.dirname, "../../public");
const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");

const heroHtml = renderToStaticMarkup(<HomeHero getStartedHref="/auth/google" />);
const hero = parse(heroHtml);

describe("the home hero", () => {
  it("leads with the headline, two sentences in one h1 and each on a line of its own, and no eyebrow", () => {
    const h1s = [...hero.querySelectorAll("h1")];
    expect(h1s).toHaveLength(1);
    expect(h1s[0].textContent).toBe("One connection to your tools.Your AI agent moves the work.");
    // Each sentence is its own block, so the second starts its own line at every width.
    const sentences = [...h1s[0].querySelectorAll(":scope > span")];
    expect(sentences.map((el) => el.textContent)).toEqual([...HERO_HEADLINE]);
    for (const el of sentences) {
      expect(el.classList.contains("block")).toBe(true);
      // One line each from 356px, where the smallest type still fits; narrower screens may wrap. A bare
      // whitespace-nowrap, at every width, clipped an earlier headline on every phone and must not come back.
      expect(el.classList.contains("min-[356px]:whitespace-nowrap")).toBe(true);
      expect(el.classList.contains("whitespace-nowrap")).toBe(false);
    }
    expect(h1s[0].classList.contains("whitespace-nowrap")).toBe(false);
    // The type follows the screen below the width where 30px no longer fits, and never goes under 22px; where it
    // does wrap, the lines are balanced, so no word is left alone.
    const size = [...h1s[0].classList].find((c) => c.startsWith("text-[length:"))!;
    expect(size).toBe("text-[length:max(22px,min(calc((100vw-48px)/14),clamp(30px,4vw,48px)))]");
    expect(h1s[0].classList.contains("[text-wrap:balance]")).toBe(true);
    expect(heroHtml).not.toContain("ONE GATEWAY");
  });

  it("builds the subtitle from the public connector list, with the serial comma, and sets the accounts claim in semibold", () => {
    const whole = HERO_SUBTITLE.join("");
    expect(whole).toBe(
      "Connect every Google, Atlassian, and Notion account once. Your agent works across all of them in the same request and moves files between them: an email attachment to Drive, a PDF onto a Jira issue."
    );
    expect(hero.body.textContent).toContain(whole);
    const strong = [...hero.querySelectorAll("p strong")];
    expect(strong.map((s) => s.textContent)).toEqual(["across all of them in the same request"]);
    expect(strong[0].classList.contains("font-semibold")).toBe(true);
    // Full ink against the softer line around it: white on the dark hero, the page's ink on a light one.
    expect(strong[0].classList.contains("text-white")).toBe(true);
    const light = parse(renderToStaticMarkup(<HomeHero getStartedHref="/auth/google" tone="light" />));
    expect(light.querySelector("p strong")!.classList.contains("text-[#1C1917]")).toBe(true);
  });

  it("has three actions in order: add it to your agent first, Google sign-in second, and Talk to Us third and quietest", () => {
    const actions = [...hero.querySelectorAll("[data-hero-actions] a")];
    expect(actions.map((a) => a.textContent)).toEqual(["Add DataToRAG to your agent", "Get Started", "Talk to Us"]);
    const [add, start, talk] = actions;
    // First: the block on the same page where a visitor picks a client. The words are the block's own title.
    expect(add.getAttribute("href")).toBe(`#${ADD_TO_AGENT_ANCHOR}`);
    // Second: sign-in, a plain anchor at the route itself (lib/sign-in.ts).
    expect(start.getAttribute("href")).toBe("/auth/google");
    expect(talk.getAttribute("href")).toBe("/contact");
    // One filled button, one outlined, one plain link: the weight follows the order.
    const filled = (a: Element) => a.classList.contains("bg-white");
    const outlined = (a: Element) => a.classList.contains("border");
    expect([filled(add), outlined(add)]).toEqual([true, false]);
    expect([filled(start), outlined(start)]).toEqual([false, true]);
    expect([filled(talk), outlined(talk)]).toEqual([false, false]);
    expect(talk.classList.contains("underline")).toBe(true);
    // On a light page the filled button is the brand blue, and still the only filled one.
    const light = parse(renderToStaticMarkup(<HomeHero getStartedHref="/auth/google" tone="light" />));
    const lightActions = [...light.querySelectorAll("[data-hero-actions] a")];
    expect(lightActions.map((a) => a.classList.contains("bg-[#2D5BD6]"))).toEqual([true, false, false]);
  });

  it("names the first button for click analytics, and leaves the sign-in button as the click listener expects it", () => {
    const [add, start, talk] = [...hero.querySelectorAll("[data-hero-actions] a")];
    // The click on the first button is the analytics SDK's own click event, named by this attribute.
    expect(add.getAttribute("data-ph-capture-attribute-cta")).toBe("home_hero_add_to_agent");
    // `signin_started` reads `data-cta` off the anchor and has always sent null from this button. A value here
    // would change that event's property; so would any attribute the SDK copies onto its click event.
    for (const a of [start, talk]) {
      expect([...a.attributes].map((attr) => attr.name).filter((name) => name.startsWith("data-"))).toEqual([]);
    }
  });

  it("says, signed out, that no account is needed first, in the block's own sentence; signed in, it does not", () => {
    const note = hero.querySelector("[data-hero-actions] + p")!;
    expect(note.textContent).toBe(NO_ACCOUNT_FIRST);
    expect(NO_ACCOUNT_FIRST).toBe("No account needed first: your client asks you to sign in with Google when it connects.");
    const signedIn = parse(renderToStaticMarkup(<HomeHero getStartedHref="/auth/google" signedIn />));
    // The same three actions, so the absence is of the sentence and not of the hero.
    expect([...signedIn.querySelectorAll("[data-hero-actions] a")].map((a) => a.textContent)).toEqual([
      "Add DataToRAG to your agent",
      "Get Started",
      "Talk to Us",
    ]);
    expect(signedIn.body.textContent).not.toContain("No account needed first");
  });

  it("keeps one place beside the ask for a line the page may pass, and renders nothing there without one", () => {
    const tags = (doc: Document) => [...doc.body.firstElementChild!.children].map((el) => el.tagName);
    const without = tags(hero);
    const withNote = parse(renderToStaticMarkup(<HomeHero getStartedHref="/auth/google" note="A line the page passes." />));
    const slot = withNote.querySelector("[data-hero-note]")!;
    expect(slot.textContent).toBe("A line the page passes.");
    // After the ask and its sentence, before the trust line, and one element more than without it.
    expect(slot.previousElementSibling!.textContent).toBe(NO_ACCOUNT_FIRST);
    expect(slot.nextElementSibling!.textContent).toContain("Google-verified since June 2026");
    expect(tags(withNote)).toHaveLength(without.length + 1);
    expect(hero.querySelector("[data-hero-note]")).toBeNull();
  });

  it("says the three trust facts, links the assessment and the repository, and no longer offers self-hosting", () => {
    const text = hero.body.textContent!;
    expect(text).toContain("Google-verified since June 2026 · CASA Tier 2 assessed · Open source");
    expect(text).not.toMatch(/self-host/i);
    const links = [...hero.querySelectorAll("a")];
    expect(links.find((a) => a.textContent === "CASA Tier 2 assessed")!.getAttribute("href")).toBe("/blog/casa-tier-2-verified");
    const repo = links.find((a) => a.textContent!.startsWith("Open source"))!;
    expect(repo.getAttribute("href")).toBe("https://github.com/datatorag/mcp-gateway");
    expect(repo.querySelector("svg")).not.toBeNull();
  });

  it("is the words and the ask and nothing drawn: no canvas, no picture, and it ends at the trust line", () => {
    // The hero rendered, so an absence below is not an empty document.
    expect(hero.querySelectorAll("h1")).toHaveLength(1);
    expect(hero.querySelectorAll("canvas")).toHaveLength(0);
    expect(hero.querySelectorAll("img")).toHaveLength(0);
    expect(hero.querySelector("[aria-roledescription]")).toBeNull();
    const root = hero.body.firstElementChild!;
    expect(root.lastElementChild!.textContent).toContain("Google-verified since June 2026");
    // Rendered on the server, with no state of its own: the file is not a client module.
    const source = readFileSync(join(import.meta.dirname, "home-hero.tsx"), "utf8");
    expect(source).toContain("export function HomeHero");
    expect(/^\s*["']use client["']/m.test(source)).toBe(false);
  });

  it("uses no dash as punctuation and says agent, never assistant", () => {
    expect(hero.body.textContent).not.toMatch(/[\u2013\u2014]/);
    expect(hero.body.textContent).not.toMatch(/assistant/i);
  });
});

describe("the hero's height (SCRUM-507)", () => {
  it("comes from its content, never from the window: nothing in the first section sizes itself by the viewport's height", () => {
    // A `min-h-screen` on the background wrapper once made the section as
    // tall as the window, which on a tall window left an empty band under the
    // Trusted by row. The class names are read from the source, because the
    // background is a WebGL component that does not render in this DOM.
    const read = (rel: string) => readFileSync(join(import.meta.dirname, rel), "utf8");
    const page = read("../app/page.tsx");
    const section = page.slice(page.indexOf("<ShaderBackground>"), page.indexOf("</ShaderBackground>"));
    expect(section).toContain("<HomeHero");
    const sources = { "shader-background.tsx": read("shader-background.tsx"), "page.tsx hero": section, "home-hero.tsx": read("home-hero.tsx"), "trusted-by.tsx": read("trusted-by.tsx") };
    for (const [name, text] of Object.entries(sources)) {
      const classes = [...text.matchAll(/className=(?:"([^"]*)"|\{[^}]*\})/g)].map((m) => m[0]).join(" ");
      expect(classes, name).not.toMatch(/\b(min-h-screen|h-screen|min-h-dvh|h-dvh|min-h-svh|h-svh)\b/);
      expect(classes, name).not.toMatch(/\[[^\]]*\d(vh|dvh|svh|lvh)\b/);
    }
  });
});

describe("the slot above the headline", () => {
  it("sets what it is given directly before the h1, out of the flow, and renders nothing when given nothing", () => {
    const withChip = parse(renderToStaticMarkup(<HomeHero getStartedHref="/auth/google" above={<a href="/pricing">offer</a>} />));
    const slot = withChip.querySelector("h1")!.previousElementSibling!;
    expect(slot.textContent).toBe("offer");
    // Absolute and anchored to the heading's top edge: the headline does not move when the chip comes or goes.
    expect(slot.classList.contains("absolute")).toBe(true);
    expect(slot.classList.contains("bottom-full")).toBe(true);
    expect(hero.querySelector("h1")!.previousElementSibling).toBeNull();
  });
});

describe("the Trusted by row", () => {
  const row = (tone: "dark" | "light") => parse(renderToStaticMarkup(<TrustedBy tone={tone} />));

  it("shows every entry of the list, in order, each named once", () => {
    const items = [...row("dark").querySelectorAll("li")];
    expect(items).toHaveLength(TRUSTED_BY.length);
    items.forEach((li, i) => {
      const entry = TRUSTED_BY[i];
      const img = li.querySelector("img")!;
      // Named by the image's alt, or by the words beside an icon; never both, never neither.
      expect(img.getAttribute("alt"), entry.name).toBe(entry.nameBeside ? "" : entry.name);
      expect(li.textContent, entry.name).toBe(entry.nameBeside ? entry.name : "");
    });
  });

  it("points only at files that exist", () => {
    for (const entry of TRUSTED_BY) {
      expect(existsSync(join(PUBLIC_DIR, "trusted-by", entry.file)), entry.file).toBe(true);
      if (entry.fileOnDark) expect(existsSync(join(PUBLIC_DIR, "trusted-by", entry.fileOnDark)), entry.fileOnDark).toBe(true);
    }
  });

  it("is white on a dark ground, except a mark that keeps its colors, and in its own colors on a light one", () => {
    const tinted = (img: Element) => img.className.includes("brightness-0");
    const dark = [...row("dark").querySelectorAll("img")];
    dark.forEach((img, i) => {
      const entry = TRUSTED_BY[i];
      if (entry.fileOnDark) expect(img.getAttribute("src")).toBe(`/trusted-by/${entry.fileOnDark}`);
      expect(tinted(img), entry.name).toBe(!entry.fileOnDark && !entry.keepColors);
    });
    const light = [...row("light").querySelectorAll("img")];
    light.forEach((img, i) => {
      expect(img.getAttribute("src")).toBe(`/trusted-by/${TRUSTED_BY[i].file}`);
      expect(tinted(img)).toBe(false);
    });
  });
});
