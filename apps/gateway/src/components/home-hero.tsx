import Link from "next/link";
import type { ReactNode } from "react";
import { GithubMark, REPOSITORY_URL } from "@/components/github-mark";
import { ADD_TO_AGENT_TITLE, NO_ACCOUNT_FIRST } from "@/lib/mcp-clients";
import { cn } from "@/lib/utils";

/** The headline's two sentences, each on a line of its own; the second is set in the lighter blue. */
export const HERO_HEADLINE = ["One connection to your tools.", "Your AI agent moves the work."] as const;
/** The subtitle in three parts; the middle one is the claim set in semibold and full ink. Both examples are shipped
 * moves: an email attachment into Drive (`gmail_save_attachment_to_drive`, or `drive_upload_file` with an attachment
 * reference), and a PDF onto a Jira issue (`jira_add_attachment` takes an attachment, a Drive file, or an upload). It
 * holds for every public service: each tool takes an `account`, a user can connect more than one account of a
 * service, and one request can make calls on several of them. */
export const HERO_SUBTITLE = [
  "Connect every Google, Atlassian, and Notion account once. Your agent works ",
  "across all of them in the same request",
  " and moves files between them: an email attachment to Drive, a PDF onto a Jira issue.",
] as const;

/** The id of the "Add to your agent" block's section on the home page: the hero's first button goes to it, and the
 * page sets it on the section, so the link and its target are one value. */
export const ADD_TO_AGENT_ANCHOR = "add-to-your-agent";

/**
 * The top of the home page: the headline, the subtitle, the ask, and the
 * trust line under it, in one centered column at every width. What the page
 * sets under it (the demo) is the page's.
 *
 * The ask is three actions: add DataToRAG to the agent a visitor already
 * uses (the block further down this page), get started (Google sign-in, or
 * the dashboard for a visitor who is signed in), and talk to us.
 *
 * Rendered on the server: it holds no state.
 *
 * `tone` is the ground it is drawn on. The home page is "dark", over the
 * animated background. "light" is the same hero for a light page.
 */
export function HomeHero({
  getStartedHref,
  signedIn = false,
  tone = "dark",
  above,
  note,
}: {
  /** Where Get Started goes: the address that starts sign-in, or the dashboard for a visitor who is signed in. */
  getStartedHref: string;
  /** Signed in: the line saying no account is needed first is left out. */
  signedIn?: boolean;
  /** One short line set beside the ask, after the buttons and before the trust line. Nothing is rendered, and no
   * room is kept, without it. */
  note?: ReactNode;
  tone?: "light" | "dark";
  /** Something small to set directly above the headline (the promo chip). It is placed out of the flow, in the
   * hero's top padding, so the headline does not move when it appears or goes. */
  above?: ReactNode;
}) {
  const dark = tone === "dark";
  const soft = dark ? "text-white/80" : "text-[#57534E]";
  const muted = dark ? "text-white/60" : "text-[#78716C]";

  return (
    <div className={cn("relative mx-auto w-full max-w-[1160px] px-6 text-center", dark ? "text-white" : "text-[#1C1917]")}>
      {above ? <div className="absolute inset-x-0 bottom-full mb-3 flex justify-center">{above}</div> : null}
      {/* One sentence per line, at every width that can hold one. The type follows the screen where 30px no longer
          fits: the longer sentence is 13.9em wide in this face and tracking, so a 14th of the column (the screen
          less the 48px of gutters) keeps it on one line, down to a 22px floor. That is about 24px on a 390px
          phone, and 30px again from about 470px, so wider screens are as they were. Under 356px the floor would
          overflow, so there the sentences may wrap, balanced, and nothing runs off the screen. Measured in a
          browser at 320 to 430; re-measure if the copy, the face, the tracking, or the gutters change. */}
      <h1 className="mx-auto max-w-[18em] text-[length:max(22px,min(calc((100vw-48px)/14),clamp(30px,4vw,48px)))] font-semibold leading-[1.08] tracking-[-0.03em] [text-wrap:balance]">
        <span className="block min-[356px]:whitespace-nowrap">{HERO_HEADLINE[0]}</span>
        <span className={cn("block min-[356px]:whitespace-nowrap", dark ? "text-[#BFD3FF]" : "text-[#2D5BD6]")}>{HERO_HEADLINE[1]}</span>
      </h1>
      <p className={cn("mx-auto mt-3.5 max-w-[640px] text-base leading-normal sm:text-lg", soft)}>
        {HERO_SUBTITLE[0]}
        <strong className={cn("font-semibold", dark ? "text-white" : "text-[#1C1917]")}>{HERO_SUBTITLE[1]}</strong>
        {HERO_SUBTITLE[2]}
      </p>
      {/* Three actions, weighted in order. On a phone the first has a line to itself and the other two share the
          next, because the three do not fit one line there. */}
      <div data-hero-actions="" className="mt-5 flex flex-wrap items-center justify-center gap-x-3 gap-y-2.5">
        {/* First: the client step, for a visitor who already has an agent. It goes to the block on this page; the
            click is the analytics SDK's own click event, named by the attribute. */}
        <a
          href={`#${ADD_TO_AGENT_ANCHOR}`}
          data-ph-capture-attribute-cta="home_hero_add_to_agent"
          className={cn(
            "rounded-full px-7 py-3 text-[15px] font-semibold transition-all",
            dark ? "bg-white text-[#1a3a8f] hover:bg-white/90" : "bg-[#2D5BD6] text-white hover:bg-[#2D5BD6]/90"
          )}
        >
          {ADD_TO_AGENT_TITLE}
        </a>
        {/* Second: get started. A plain anchor: signed out, the href starts sign-in, which must never be
            prefetched (lib/sign-in.ts). No `data-` attribute: the click listener reads `data-cta` from it, and
            this button sends none. */}
        <a
          href={getStartedHref}
          className={cn(
            "rounded-full border px-7 py-3 text-[15px] font-semibold transition-all",
            dark ? "border-white/35 hover:border-white/50 hover:bg-white/10" : "border-[#D6D3D1] hover:bg-black/5"
          )}
        >
          Get Started
        </a>
        <Link
          href="/contact"
          className={cn(
            "px-2 py-3 text-[15px] font-semibold underline decoration-current/40 underline-offset-4 transition-opacity hover:opacity-80",
            soft
          )}
        >
          Talk to Us
        </Link>
      </div>
      {/* Beside the first button, what makes it the first: the client step needs no account. Not said to a visitor
          who has one. */}
      {signedIn ? null : <p className={cn("mx-auto mt-3 max-w-[640px] text-balance text-sm leading-normal", soft)}>{NO_ACCOUNT_FIRST}</p>}
      {note ? (
        <p data-hero-note="" className={cn("mx-auto mt-2 max-w-[640px] text-balance text-sm leading-normal", soft)}>
          {note}
        </p>
      ) : null}
      {/* The trust signal stays next to the ask: the objection to a hosted gateway is raised at the button, so it
          is answered there. Plain text and links, not a badge. */}
      <p className={cn("mt-3.5 text-[13px]", muted)}>
        Google-verified since June 2026 ·{" "}
        <Link href="/blog/casa-tier-2-verified" className="underline decoration-current/40 underline-offset-2 hover:opacity-80">
          CASA Tier 2 assessed
        </Link>{" "}
        ·{" "}
        <a href={REPOSITORY_URL} target="_blank" rel="noopener noreferrer" className="hover:opacity-80">
          Open source
          <GithubMark size={13} className="-mt-0.5 ml-1.5 inline" />
          <span className="sr-only"> on GitHub</span>
        </a>
      </p>
    </div>
  );
}
