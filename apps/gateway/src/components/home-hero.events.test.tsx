// @vitest-environment jsdom

/**
 * What a click on each of the hero's three actions sends, with the page's
 * real click listener mounted beside the hero.
 *
 * The reach of this, stated: it proves the handlers are wired (which event,
 * which properties, which href the browser would follow). It cannot prove an
 * event arrives anywhere. The analytics SDK is replaced by a spy here, and in
 * a driven browser the real SDK sends nothing at all.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const { capture } = vi.hoisted(() => ({ capture: vi.fn() }));
vi.mock("posthog-js", () => ({
  default: {
    capture,
    get_session_id: () => "session-1",
    get_distinct_id: () => "person-1",
    persistence: { get_initial_props: () => ({ $initial_gclid: "Cj0KCQ", $initial_utm_source: "google" }) },
  },
}));

import { AttributionLinks } from "./attribution-links";
import { ADD_TO_AGENT_ANCHOR, HomeHero } from "./home-hero";
import { EVENTS } from "@/lib/analytics";

let container: HTMLDivElement;
let root: Root;

/** A plain left click, with the navigation jsdom cannot perform refused after
 * the capture-phase listener has run, as the browser would run it. */
function click(anchor: HTMLAnchorElement) {
  anchor.addEventListener("click", (e) => e.preventDefault());
  act(() => {
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
}

const action = (text: string) =>
  [...container.querySelectorAll<HTMLAnchorElement>("[data-hero-actions] a")].find((a) => a.textContent === text)!;

beforeEach(() => {
  capture.mockReset();
  window.history.replaceState(null, "", "/");
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <>
        <AttributionLinks />
        <HomeHero getStartedHref="/auth/google" />
      </>
    )
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("a click on the hero's actions", () => {
  it("Get Started: sends signin_started for this page with no button name, and carries the visit's attribution to sign-in", () => {
    const start = action("Get Started");
    click(start);
    expect(capture.mock.calls).toEqual([[EVENTS.SIGNIN_STARTED, { page: "/", cta: null, has_next: false }]]);
    const followed = new URL(start.href);
    expect(followed.pathname).toBe("/auth/google");
    // The session and the ad click id go with the link, so the server's signup event and the Ads conversion that
    // follows a new account can be joined to this visit.
    expect(followed.searchParams.get("a_sid")).toBe("session-1");
    expect(followed.searchParams.get("a_did")).toBe("person-1");
    expect(followed.searchParams.get("a_gclid")).toBe("Cj0KCQ");
    expect(followed.searchParams.get("a_utm_source")).toBe("google");
    // Marked busy, so a second click while the redirect is on its way is refused and not counted twice.
    expect(start.getAttribute("aria-busy")).toBe("true");
    click(start);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("Add DataToRAG to your agent: stays on the page, starts no sign-in, and is named for the click event the SDK sends itself", () => {
    const add = action("Add DataToRAG to your agent");
    click(add);
    expect(capture).not.toHaveBeenCalled();
    expect(add.getAttribute("href")).toBe(`#${ADD_TO_AGENT_ANCHOR}`);
    expect(new URL(add.href).search).toBe("");
    expect(add.getAttribute("data-ph-capture-attribute-cta")).toBe("home_hero_add_to_agent");
    expect(add.hasAttribute("aria-busy")).toBe(false);
  });

  it("Talk to Us: goes to the contact page with nothing added, and sends no event of its own", () => {
    const talk = action("Talk to Us");
    click(talk);
    expect(capture).not.toHaveBeenCalled();
    expect(new URL(talk.href).pathname).toBe("/contact");
    expect(new URL(talk.href).search).toBe("");
  });
});
