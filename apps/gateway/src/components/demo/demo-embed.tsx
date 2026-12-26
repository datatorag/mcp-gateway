/** One scripted demo window on its own, for a surface that is not the demo
 * grid: a blog post that carries a `<!-- demo:<id> -->` marker (see
 * `lib/demo-embed.ts`), and the home page, directly under its headline.
 *
 * THE DISCLOSURE COMES WITH IT. The window replays an authored script over
 * sample data, and any surface showing one without saying so presents a
 * recording as a live session. `DemoBento` renders the sentence
 * unconditionally for the grid; this is the same rule for a window shown
 * alone, so the caption is part of the component and a caller cannot leave
 * it off. `demo-embed.render.test.tsx` looks for it in the output.
 *
 * No composer link and no stagger: the window is read where it stands and
 * should start when it scrolls into view, and the page around it has its own
 * call to action.
 *
 * `tone` is the ground the caption is read on: "dark" sets it in a light ink
 * (the home page's hero). It changes the caption's color and nothing else.
 */

import { cn } from "@/lib/utils";
import { DEMO_DISCLOSURE } from "./demo-bento";
import { DEMO_WINDOWS } from "./demo-layout";
import { DemoWindow } from "./demo-section";

/** The script ids a post may name. */
export const EMBEDDABLE_DEMO_IDS: readonly string[] = Object.keys(DEMO_WINDOWS);

export function DemoEmbed({
  id,
  tone = "light",
  className,
}: {
  id: string;
  tone?: "light" | "dark";
  /** Replaces the figure's own vertical margin. */
  className?: string;
}) {
  if (!DEMO_WINDOWS[id]) return null;
  return (
    <figure className={cn("my-8", className)}>
      <DemoWindow id={id} startDelayMs={0} />
      <figcaption className={cn("mt-3 text-center text-sm", tone === "dark" ? "text-white/70" : "text-muted-foreground")}>
        {DEMO_DISCLOSURE}
      </figcaption>
    </figure>
  );
}
