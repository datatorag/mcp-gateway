// @vitest-environment jsdom

/**
 * Does the disclosure actually REACH THE DOM?
 *
 * demo-copy.test.ts pins the disclosure's TEXT, which catches a reword and
 * catches nothing else. Deleting the element that renders it, or wrapping it
 * in a condition, passes that test and the entire rest of the suite while
 * shipping a scripted replay with nothing marking it as scripted.
 *
 * That is not hypothetical here. The disclosure was moved inside this
 * component precisely because it once lived in a caller's subhead behind a
 * comment asking future callers to carry it, a second caller arrived, and the
 * comment was the only thing between us and presenting a recording as a live
 * session on a lead-capture page. Making it structural was the fix; this test
 * is what keeps the fix.
 *
 * So the assertion is the crude one: render the component the way each real
 * caller does, and look for the sentence in the output.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", NoopResizeObserver);
if (typeof Element !== "undefined" && !("getAnimations" in Element.prototype)) {
  (Element.prototype as unknown as { getAnimations: () => unknown[] }).getAnimations =
    () => [];
}

const { DemoBento, DEMO_DISCLOSURE } = await import("./demo-bento");
const {
  DEMO_CTA_ACTION,
  DEMO_CTA_ALTERNATIVE,
  DEMO_CTA_SUPPORT,
  DEMO_HEADING,
  DEMO_STANDFIRST,
} = await import("./demo-copy");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(node: React.ReactElement) {
  act(() => root.render(node));
  return container.textContent ?? "";
}

describe("the demo disclosure reaches the DOM", () => {
  it("renders for the home page shape: heading, standfirst, prompt link", () => {
    const text = render(
      <DemoBento
        heading={DEMO_HEADING}
        promptHref="/auth/login"
        promptLabel="Sign in to run your own prompt"
        standfirst={DEMO_STANDFIRST}
      />
    );
    expect(text).toContain(DEMO_DISCLOSURE);
  });

  it("renders for the lead page shape: its own heading, standfirst and CTA, no composer", () => {
    // The caller that made this structural, in its current shape: it keeps a
    // message-matched heading of its own and takes the shared standfirst and
    // CTA, but still passes no prompt, because a route out of every row is
    // what would compete with the form that page exists to collect.
    const text = render(
      <DemoBento
        ctaHref="/auth/login"
        heading="Watch Claude work inside Google Workspace"
        standfirst={DEMO_STANDFIRST}
      />
    );
    expect(text).toContain(DEMO_DISCLOSURE);
    expect(text).toContain(DEMO_STANDFIRST[0]);
    expect(text).toContain(DEMO_CTA_ACTION);
    expect(text).toContain(DEMO_CTA_SUPPORT);
  });

  it("renders no CTA at all when a caller omits the href", () => {
    // The opt-in half. A surface that wants the windows without a route off
    // the page must be able to have that, which is the state the lead page
    // was in until the CTA was deliberately added to it.
    const text = render(<DemoBento heading={DEMO_HEADING} />);
    expect(text).toContain(DEMO_DISCLOSURE);
    expect(text).not.toContain(DEMO_CTA_ACTION);
  });

  it("gives both surfaces the identical CTA, so they cannot drift apart", () => {
    const home = render(
      <DemoBento ctaHref="/dashboard" heading={DEMO_HEADING} standfirst={DEMO_STANDFIRST} />
    );
    act(() => root.unmount());
    container.remove();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const lead = render(
      <DemoBento
        ctaHref="/auth/login"
        heading="Watch Claude work inside Google Workspace"
        standfirst={DEMO_STANDFIRST}
      />
    );
    for (const line of [DEMO_CTA_ACTION, DEMO_CTA_SUPPORT, DEMO_DISCLOSURE, DEMO_STANDFIRST[0]]) {
      expect(home).toContain(line);
      expect(lead).toContain(line);
    }
  });

  it("renders one row per script, each with a window, in the order the scripts are listed", async () => {
    // A script with no row never reaches the page, and a row with no window
    // layout renders its claim beside nothing. Both are silent: the grid just
    // comes out one short.
    const { DEMO_SCRIPTS } = await import("./demo-scripts");
    const { DEMO_WINDOWS } = await import("./demo-layout");
    render(<DemoBento heading={DEMO_HEADING} />);
    const headers = [...container.querySelectorAll(".uppercase")].map(
      (el) => el.textContent
    );
    expect(headers).toEqual(DEMO_SCRIPTS.map((s) => DEMO_WINDOWS[s.id].service));
    expect(headers).toHaveLength(5);
    expect(headers).toContain("Gmail to Jira");
  });

  it("leaves out a row its caller shows elsewhere on the page, and still captions every window it keeps", async () => {
    const { DEMO_SCRIPTS } = await import("./demo-scripts");
    const { DEMO_WINDOWS } = await import("./demo-layout");
    const text = render(<DemoBento heading={DEMO_HEADING} omit={["accounts"]} />);
    const headers = [...container.querySelectorAll(".uppercase")].map((el) => el.textContent);
    expect(headers).toEqual(DEMO_SCRIPTS.filter((s) => s.id !== "accounts").map((s) => DEMO_WINDOWS[s.id].service));
    expect(headers).toHaveLength(4);
    expect(container.querySelectorAll("[data-demo-disclosure]")).toHaveLength(4);
    expect(text).not.toContain("DataToRAG searches your work and personal accounts in the same turn.");
    // The sides still alternate by position: the second row kept is the reversed one.
    const rows = [...container.querySelectorAll(".rounded-2xl")];
    expect(rows.map((row) => row.classList.contains("lg:flex-row-reverse"))).toEqual([false, true, false, true]);
  });

  it("says what the reader wants on the Jira row, and names no limit in anyone else's product", () => {
    // The line named Claude's Atlassian connector and a limit read from its
    // tool list on 2026-10-09. No vendor page read since supports it, so the
    // row says what we do and nothing about anyone else.
    const text = render(<DemoBento heading={DEMO_HEADING} />);
    expect(text).toContain(
      "You wanted the email and its PDF on the Jira issue, not downloaded and attached by hand."
    );
    expect(text).not.toMatch(/Claude's \w+ connector (cannot|can't|is signed in|can make)/);
    expect(text).toContain(
      "DataToRAG puts the email and its PDF on the issue, once you approve it in the Agent."
    );
  });

  it("captions every window with the disclosure, and keeps it out of the header", () => {
    // The disclosure used to be one paragraph under the heading. It is now a
    // caption under each window (SCRUM-400), so the count is the guard: a row
    // that lost its caption would still leave the sentence on the page four
    // times, and a "contains" check would pass.
    render(<DemoBento heading={DEMO_HEADING} standfirst={DEMO_STANDFIRST} />);
    const windows = container.querySelectorAll(".uppercase");
    const captions = [...container.querySelectorAll("[data-demo-disclosure]")];
    expect(windows.length).toBe(5);
    expect(captions).toHaveLength(windows.length);
    for (const caption of captions) {
      expect(caption.textContent).toBe(DEMO_DISCLOSURE);
      // Each caption sits in the same column as a window, directly after it.
      expect(caption.previousElementSibling?.querySelector(".uppercase")).not.toBeNull();
    }
    const header = container.querySelector("h2")!.parentElement!;
    expect(header.textContent).not.toContain(DEMO_DISCLOSURE);
    // One line under the heading, not three.
    expect(header.querySelectorAll("p")).toHaveLength(DEMO_STANDFIRST.length);
    expect(DEMO_STANDFIRST).toHaveLength(1);
  });

  it("says the other route exists beside the CTA, and only when there is a CTA", () => {
    const withCta = render(
      <DemoBento ctaHref="/dashboard" heading={DEMO_HEADING} standfirst={DEMO_STANDFIRST} />
    );
    expect(withCta).toContain(DEMO_CTA_ALTERNATIVE);
    expect(withCta.indexOf(DEMO_CTA_ACTION)).toBeLessThan(
      withCta.indexOf(DEMO_CTA_ALTERNATIVE)
    );
    act(() => root.unmount());
    container.remove();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const without = render(<DemoBento heading={DEMO_HEADING} standfirst={DEMO_STANDFIRST} />);
    expect(without).not.toContain(DEMO_CTA_ALTERNATIVE);
  });

  it("renders even when a caller passes an empty standfirst", () => {
    const text = render(<DemoBento heading={DEMO_HEADING} standfirst={[]} />);
    expect(text).toContain(DEMO_DISCLOSURE);
  });

  it("puts the standfirst ABOVE the disclosure, never in place of it", () => {
    const text = render(
      <DemoBento heading={DEMO_HEADING} standfirst={DEMO_STANDFIRST} />
    );
    // Both present, and in that order. A standfirst that displaced the
    // disclosure would still satisfy a naive "contains" check on itself.
    expect(text).toContain(DEMO_STANDFIRST[0]);
    expect(text.indexOf(DEMO_STANDFIRST[0])).toBeLessThan(
      text.indexOf(DEMO_DISCLOSURE)
    );
  });
});
