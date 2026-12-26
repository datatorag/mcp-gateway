"use client";

import { useEffect, type RefObject } from "react";

/**
 * Size an element to the viewport space REMAINING BELOW whatever sits above it.
 *
 * WHY THIS IS NOT JUST `h-dvh`. A full-height shell written as `100dvh`
 * assumes it starts at the top of the viewport. When anything pushes it down,
 * the shell keeps its full viewport height and its BOTTOM goes off-screen by
 * exactly the amount it was pushed — so the thing anchored to the bottom, a
 * chat composer in our case, is the part that disappears. Measured on
 * production: shell top 36, height 1000, bottom 1036 in a 1000px viewport,
 * composer clipped, and the page able to scroll by exactly 36.
 *
 * WHAT PUSHES IT DOWN HERE. The dashboard's promo bar sits above the shell
 * for a signed-in user who is not paying, while a campaign runs and until
 * that browser dismisses it. Nothing else is above the shell today.
 *
 * WHY IT MEASURES RATHER THAN SUBTRACTING A KNOWN VALUE. The offset is not one
 * number: the bar is there or it is not, and its height follows its text and
 * the width of the window. It could also arrive as padding on the body or as
 * a box in the flow. Reading the element's own top edge covers each, and
 * covers whatever gets added above the app next, without knowing anything
 * about it.
 *
 * THE OBSERVERS ARE THE POINT, not defensive garnish. What sits above the
 * shell arrives late (the bar is decided in an effect, after the first
 * paint): a measurement taken before the node exists and has real height
 * reads a page it has not reached yet, and reports a clean result that is
 * about a different page than the one the user ends up looking at. So this
 * re-measures when the body's children change, when its style attribute
 * changes, when the body resizes, and on viewport resize.
 */
export function useFitBelowTopChrome(
  ref: RefObject<HTMLElement | null>,
  enabled: boolean
) {
  useEffect(() => {
    const el = ref.current;
    if (!enabled || !el) return;

    let frame = 0;

    const measure = () => {
      // Distance from the top of the DOCUMENT, so a scrolled page cannot make
      // the reading drift. Once the fit is correct the page will not scroll,
      // but it can be scrolled at the moment this first runs.
      const top = el.getBoundingClientRect().top + window.scrollY;
      const fits = Math.max(0, window.innerHeight - top);
      // Only write when it actually changes: an unconditional style write
      // inside a ResizeObserver on an ancestor is a feedback loop.
      const next = `${fits}px`;
      if (el.style.height !== next) el.style.height = next;
    };

    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };

    schedule();
    window.addEventListener("resize", schedule);

    const resize = new ResizeObserver(schedule);
    resize.observe(document.body);

    const mutate = new MutationObserver(schedule);
    mutate.observe(document.body, {
      childList: true,
      attributes: true,
      attributeFilter: ["style", "class"],
    });

    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
      resize.disconnect();
      mutate.disconnect();
      // Hand the element back the way it was found, so a route change out of
      // the full-height mode does not leave a pinned pixel height behind.
      el.style.height = "";
    };
  }, [ref, enabled]);
}
