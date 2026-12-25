"use client";

import { skillContinueMessage } from "@/lib/skill-links";
import posthog from "posthog-js";
import { EVENTS } from "@/lib/analytics";
import { connectLandingLine } from "./agent-connect-copy";
import { recipientLines } from "./approval-recipients";
import type {
  Suggestion as SuggestionItem,
  SuggestionContext,
} from "@/gateway/agent/suggestion-generator";

/** The browser's IANA zone for a skill run (SCRUM-242), so the run message
 * can say what day it is where the user is. The server validates it and
 * stamps its own time; a browser that cannot say sends nothing. */
function browserZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { useChat } from "@ai-sdk/react";
import { AgentMeter, type AgentQuota } from "./agent-meter";
import type { ConnectedAccount } from "./connections/types";
import { DefaultChatTransport } from "ai";
import { approvalAnswerSender } from "./approval-answers";

import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import {
  PromptInput,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
} from "@/components/ai-elements/prompt-input";
import { Suggestion, Suggestions } from "@/components/ai-elements/suggestion";
import { Lock } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import Link from "next/link";
import { ConnectGrantContext, ConnectPart, ConnectReturnContext, RunControlContext } from "./agent-parts";
import { SERVICES } from "./connections/services";
import {
  ALWAYS_OFFERED_SERVICE_IDS,
  offeredServices,
} from "./connections/service-registry";
import { buttonVariants } from "@/components/ui/button";
import {
  AGENT_CAP_BODY,
  AGENT_CAP_PRIMARY_ACTION,
  AGENT_CAP_PRIMARY_HREF,
  AGENT_CAP_SECONDARY_ACTION,
  AGENT_CAP_SECONDARY_HREF,
  agentCapTitle,
} from "./agent-cap-copy";
import {
  COMPOSER_PLACEHOLDER_AWAITING_CONFIRM,
  COMPOSER_PLACEHOLDER_READY,
  PANEL_HEADING,
  PANEL_STANDFIRST,
} from "./agent-composer-copy";
import {
  APPROVAL_ROOM_FULL_ERROR,
  TOO_MANY_ANSWERS_ERROR,
  TOO_MANY_ANSWER_REQUESTS_ERROR,
  RUN_ID_HEADER,
  RUNS_CAP_HEADER,
  RUNS_REMAINING_HEADER,
  THREAD_ID_HEADER,
} from "@/gateway/playground/quota-headers";
import {
  errorBubbleText,
  GENERIC_ERROR,
  hasPendingApproval,
  MessageList,
  messageText,
  type FeedbackState,
  type MessageTextSize,
  type PlaygroundMessage,
} from "./playground-presentation";
import { cn } from "@/lib/utils";
import { SignInConsent } from "@/components/sign-in-consent";
import { AddToAgent } from "@/components/add-to-agent";
import { AfterAnswerAgentCard, answeredWithTool } from "./agent-after-answer";

/** Thrown by the transport for a 429, and never shown: the cap panel replaces
 * the composer instead, so rendering this sentinel would put an internal
 * string in front of the user. */
const CAP_EXCEEDED = "cap_exceeded";

/** Shown in the error bubble when the request limiter, not the run
 * allowance, refused a turn. Nothing was spent and nothing is used up. */
export const RATE_LIMITED =
  "That was a lot of requests in a short time. Wait a moment, then send it again.";

/** Shown when an answer to an approval card is refused because the
 * conversation, as this page holds it, carries more answered cards than one
 * request may. Opening the conversation again clears them: a stored
 * conversation comes back with no answered card in it. */
export const TOO_MANY_ANSWERS =
  "This conversation is holding more answered approval cards than one request can carry, so nothing was run. " +
  "Open the conversation again from your list to clear them, then continue.";

/** Shown when an answer to an approval card was refused before it was taken:
 * the person has as many answer requests in flight as one user may, or there
 * was no room to hold the answer. The card reads as answered on this page
 * and has nothing left to press, so the sentence does not ask for the answer
 * again. It names what works: a new message, which the agent answers with a
 * new card. */
export const APPROVAL_NOT_TAKEN =
  "This approval was not taken, so nothing was run. " +
  "The card cannot be answered again: wait a moment, then ask for the action again in a new message.";

/** The refusals that say an approval answer was not taken, by the code each
 * carries in its body. They share their status with the request limiter. */
const APPROVAL_NOT_TAKEN_ERRORS: readonly string[] = [TOO_MANY_ANSWER_REQUESTS_ERROR, APPROVAL_ROOM_FULL_ERROR];

/** Shown when the posted conversation is over the route's size limit. Every
 * later turn posts more, so trying again can never work here. */
export const CONVERSATION_TOO_LONG =
  "This conversation is too long to continue. Start a new chat to keep going.";

/** The connectable services this gateway may offer, in the shape the connect
 * control takes. Derived from the one SERVICES list rather than restated, so a
 * new connector appears in the thread without anyone remembering to add it
 * here, and filtered by the launched set (SCRUM-366), so a service whose
 * plugin has not launched is never offered. */
function connectControlServices(launched: readonly string[]) {
  return offeredServices(SERVICES, launched).map((service) => ({
    id: service.id,
    name: service.name,
    connectHref: service.connectUrl,
  }));
}

/* -------------------------------------------------------------------------- */
/* Layout                                                                      */
/* -------------------------------------------------------------------------- */

/** The two shapes this chat takes.
 *
 * `panel` is the dashboard widget: a bordered box with a heading, one block in
 * a scrolling document, sized by a max-height.
 *
 * `page` is the Agent route, where the chat IS the page — full viewport
 * height, a centred thread column, and a composer anchored to the bottom that
 * never scrolls away. There is no heading in this variant on purpose: the
 * greeting lives in the empty state, so the page does not stack a title, a
 * standfirst and an opening line on top of each other.
 *
 * ONLY presentation differs. Both variants run the same `useChat`, the same
 * send path, the same suggestions read and the same metering, because the
 * container below is shared and none of it is branched on. */
export type PlaygroundLayout = "panel" | "page";

const LAYOUT: Record<
  PlaygroundLayout,
  {
    root: string;
    /** Wraps the scrolling thread's content — this is where the centred
     * measure comes from in the page variant. */
    content: string;
    /** Extra classes applied to that content only while the thread is empty,
     * so the greeting sits in the middle of the viewport rather than pinned
     * under the top edge. */
    contentEmpty: string;
    /** The composer row. In the page variant this also carries the centring,
     * on the same measure as the thread, so the two line up. */
    footer: string;
    textarea: string;
    body: MessageTextSize;
  }
> = {
  panel: {
    // Grid, not flex, on purpose: this panel has only a max-height (it grows
    // with content up to the cap), never an explicit height. A flex column's
    // `flex-1` child never gets a *definite* height out of that —
    // `height:100%` on `use-stick-to-bottom`'s inner scroller (rendered by
    // <Conversation>) falls back to content height, so it never scrolls and
    // the outer `overflow-y-hidden` silently clips (verified live: inner grew
    // to 1131px inside a 429px box). CSS Grid's row-sizing algorithm gives the
    // `minmax(0,1fr)` row a genuinely definite size even when the grid
    // container's own height is intrinsic, so the log row — and therefore the
    // inner scroller's `height:100%` — resolves correctly once content exceeds
    // the cap, while still shrinking to content (down to min-height) for short
    // conversations. Verified in a standalone harness reproducing this exact
    // class structure (see conversation-scroll-fix.md).
    root: "relative mt-3 grid max-h-[34rem] min-h-[12rem] grid-rows-[minmax(0,1fr)_auto] rounded-xl border border-border",
    content: "gap-0 p-4",
    contentEmpty: "",
    footer: "shrink-0 border-t border-border p-3",
    textarea: "min-h-10 text-xs",
    body: "xs",
  },
  page: {
    // Same grid for the same reason, with a definite `h-full` instead of a
    // cap. Do not "simplify" this to a flex column: the height that
    // `use-stick-to-bottom` needs comes from the row track.
    root: "relative grid h-full min-h-0 grid-rows-[minmax(0,1fr)_auto] bg-background",
    content: "mx-auto w-full max-w-3xl gap-0 px-4 pt-8 pb-6 sm:px-6",
    contentEmpty: "min-h-full justify-center",
    footer: "mx-auto w-full max-w-3xl shrink-0 px-4 pb-4 pt-2 sm:px-6",
    textarea: "min-h-14 text-sm",
    body: "sm",
  },
};

/** The greeting that opens an empty full-page thread.
 *
 * This is the standfirst that used to sit above the chat as page copy. It is
 * the same sentence, moved rather than rewritten — the redesign removes the
 * stacked heading, it does not make a new claim. */
const PAGE_GREETING =
  "Ask for something and it works across your connected accounts.";

/** The empty state for a user with NO connection (SCRUM-206).
 *
 * Every prompt in the shared list needs a connection, and a new account has
 * none, so offering them live greeted a new user with six invitations that
 * would all fail. The screen's one job for this user is a connection: the
 * connect control leads, and the prompts stay visible but LOCKED under a
 * line that says connecting is what unlocks them. Same shared list, on
 * purpose, so this surface and the dashboard cards cannot drift; the lock is
 * state, not a second list. */
/** The unconnected lead: a greeting and an onboarding instruction, for EVERY
 * user with zero connections, however they arrived.
 *
 * Zero connections is what makes a user new here, not the arrival path. The
 * product does nothing without a connection, so this screen's one job for
 * such a user is to make connecting the obvious next step, and a returning
 * account that never connected is exactly as new as one that signed up a
 * minute ago. The sentence was briefly gated on the signup param, which
 * keyed the message on HOW someone arrived rather than WHAT state they are
 * in, and left the returning never-connected user with a terse line. Ruled
 * the other way: the greeting goes to everyone unconnected. The signup param
 * still matters, but only as the zero-lookup assumption of unconnectedness
 * (see `welcome` below), never as a copy switch. */
const UNCONNECTED_GREETING = "Welcome to DataToRAG.";
const UNCONNECTED_INSTRUCTION = "Connect your accounts to get started.";
const UNCONNECTED_LEAD = `${UNCONNECTED_GREETING} ${UNCONNECTED_INSTRUCTION}`;
/** The unconnected screen as two numbered steps (SCRUM-410). The control
 * already led and the prompts were already locked, but nothing SAID the
 * first thing to do was connect: people typed "log in to gmail" into the
 * composer, or went looking through other pages for where to start. A
 * number says there is an order, and which one is first. */
const UNCONNECTED_STEP_CONNECT = "1. Connect an account";
/** SCRUM-503: the client step is its own numbered step, between connecting
 * and asking, so a phone shows it without scrolling (Manuel, 2026-11-23). */
const UNCONNECTED_STEP_AGENT = "2. Add DataToRAG to your own agent";
const UNCONNECTED_PROMPTS_CAPTION = "3. Once you connect, ask for something like:";
/** Matches the dashboard prompt cards' disabled tooltip, word for word. */
const LOCKED_PROMPT_TITLE = "Connect an account to run this";
/** The genuinely-unknown state, which after SCRUM-206 is only ever a
 * client-side refetch: the control is shown by default, under an indicator
 * that reads as a CHECK in progress, not as a claim. "Connect an account to
 * get started" would be false to someone holding nine; "checking" is true to
 * everyone for the moment they see it. */
const CHECKING_ACCOUNTS = "Checking your accounts";

/** Extra request-body fields a submitted turn carries (SCRUM-223): the
 * published skill it runs and who started it. Attribution and a policy
 * switch on the server, never content; the message is the text. */
export type RunOptions = {
  skill?: string;
  skillTrigger?: "manual" | "scheduled";
  /** SCRUM-96: this run starts the thread the connect landing opened. */
  afterConnectLanding?: boolean;
};

export interface PlaygroundHandle {
  /** Seed the input with `prompt` and submit it immediately. Used by the
   * "What can I do?" prompt cards' Run action in dashboard-client.tsx and by
   * the skill deep link's last hop in agent-client.tsx. */
  runPrompt: (prompt: string, options?: RunOptions) => void;
}

/** A skill the page was asked to run that cannot run yet (SCRUM-223): a
 * service it needs is not connected. The empty state leads with that ask and
 * the connect control returns to the deep link, so the run happens after. */
export type PendingSkill = { slug: string; title: string; missingServices: string[] };

interface PlaygroundProps {
  /** The preview shown, locked, before anything is connected or while the
   * connection state is unknown. Never offered as a run to a connected user,
   * who gets the generator's own list instead (SCRUM-110, SCRUM-321). */
  prompts: SuggestionItem[];
  /** Fetch the generator's suggestions for this user. Injected rather than
   * called directly so the presentation stays drivable by canned data. */
  loadSuggestions?: () => Promise<SuggestionItem[]>;
  /** Which empty state this is, for the suggestion events. */
  suggestionContext?: SuggestionContext;
  /** SCRUM-96: the thread a connect with nowhere to return to landed in. The
   * empty state leads with the service just connected and two things it can
   * do now, and the first run is marked as coming from the landing. */
  landing?: { serviceName: string } | null;
  /** Whether the user has at least one connected account (any service). */
  hasConnectedAccount: boolean;
  /** The connected accounts themselves, for the meter's connector half.
   * PASSED DOWN, NOT FETCHED HERE (SCRUM-122): this component's only caller
   * already runs `useConnections`, and a second instance in here issued a
   * second /api/connections request on every agent-page load, both counting
   * against the same rate limiter. One hook instance, one fetch, and the
   * meter cannot disagree with the surface hosting it. */
  accounts: ConnectedAccount[];
  /** Whether the connection lookup has RESOLVED. Before it has,
   * `hasConnectedAccount` is a default, not a fact (SCRUM-114): the shared
   * hook starts every user at "nothing connected" and finds out
   * asynchronously, so branching on the boolean alone told every connected
   * user they were not connected for one fetch round trip per load. The
   * empty state renders NEITHER branch until this is true. The COMPOSER is
   * deliberately not gated on it, which is a different decision made where
   * the composer is rendered: a page with nothing to type in is
   * indistinguishable from a broken one. */
  connectionsLoaded: boolean;
  /** The service ids the connect control may offer (SCRUM-366), from the
   * same connections view as `accounts`. Defaults to the ungated services. */
  launchedServices?: readonly string[];
  /** Which shape to render. Defaults to the embedded dashboard widget, so an
   * existing caller keeps exactly what it had. */
  layout?: PlaygroundLayout;
  /** The stored conversation this chat is continuing, or null for a new one.
   *
   * PASSED WITH `initialMessages` OR NOT AT ALL. Naming a thread without
   * loading its history gives the user an empty transcript that the assistant
   * nonetheless remembers: context they cannot see, edit or clear, re-sent and
   * re-billed on every turn. The caller keys this component on the thread so
   * the two always change together. */
  threadId?: string | null;
  /** History for `threadId`, already converted to what the renderer expects. */
  initialMessages?: PlaygroundMessage[];
  /** Fired once a turn has gone out, so a thread list can pick up a new
   * conversation and its freshly written title. */
  onConversationChanged?: () => void;
  /** The signup landing (SCRUM-206). The empty state assumes nothing is
   * connected without waiting for a lookup, because a user who signed up
   * seconds ago cannot hold a connection. This is an ASSUMPTION about state,
   * not a copy switch: the unconnected copy is the same for everyone. A
   * connected user on this landing (a returning account re-signing up) still
   * gets the connected shape: the assumption yields to a known answer. */
  welcome?: boolean;
  /** SCRUM-223: a skill waiting on a connect. Null when there is none. */
  pendingSkill?: PendingSkill | null;
  /** The stored thread this conversation lives in, the moment a response
   * names it. A NEW conversation has no id until then, and the surface
   * hosting the chat needs one to reopen the conversation if the chat itself
   * stops rendering. Reported, never fed back in as `threadId`: that prop
   * keys the component, and changing it mid-stream would remount the turn. */
  onThreadKnown?: (threadId: string) => void;
}

/** Feedback is reported against the prompt that produced the answer, which is
 * the nearest USER message before this assistant message in the list. */
function precedingUserPrompt(
  messages: PlaygroundMessage[],
  messageId: string
): string {
  const index = messages.findIndex((m) => m.id === messageId);
  for (let i = index - 1; i >= 0; i--) {
    const candidate = messages[i];
    if (candidate.role === "user") return messageText(candidate);
  }
  return "";
}

/* -------------------------------------------------------------------------- */
/* Container — the only place that knows about useChat                         */
/* -------------------------------------------------------------------------- */

export const Playground = forwardRef<PlaygroundHandle, PlaygroundProps>(
  function Playground(
    {
      prompts,
      hasConnectedAccount,
      accounts,
      connectionsLoaded,
      launchedServices = ALWAYS_OFFERED_SERVICE_IDS,
      loadSuggestions,
      suggestionContext = "first_run",
      landing = null,
      layout = "panel",
      threadId = null,
      initialMessages,
      onConversationChanged,
      welcome = false,
      pendingSkill = null,
      onThreadKnown,
    },
    ref
  ) {
    const style = LAYOUT[layout];
    const isPage = layout === "page";
    const [input, setInput] = useState("");
    const [capState, setCapState] = useState<{ cap: number } | null>(null);
    /** The meter's view of the run allowance (SCRUM-94). Seeded and refreshed
     * from /api/playground/quota, nudged instantly by the per-turn quota
     * headers when they arrive. `cap: null` is the exempt state, rendered in
     * its own words by the meter. */
    const [quota, setQuota] = useState<AgentQuota | null>(null);
    const [hidden, setHidden] = useState(false);
    const [feedback, setFeedback] = useState<Record<string, FeedbackState>>({});
    const [comments, setComments] = useState<Record<string, string>>({});
    const [erroredIds, setErroredIds] = useState<ReadonlySet<string>>(
      () => new Set()
    );
    /** The generator's suggestions for a connected user (SCRUM-110): null
     * until the read returns. Never padded: fewer than three is an honest
     * answer about what the connected services can do. */
    const [generated, setGenerated] = useState<SuggestionItem[] | null>(null);
    /** The stored thread this conversation lives in, as the server named it
     * on the last turn's response (SCRUM-78). Starts as the resumed thread's
     * id; a NEW conversation learns it from the first response, because the
     * server derives it and the client cannot. It feeds ONLY the connect
     * control's return path — it must never feed the component key or the
     * transport, which stay on the `threadId` prop so the conversation does
     * not remount mid-stream. */
    const [serverThreadId, setServerThreadId] = useState<string | null>(
      threadId
    );
    /** The run the current turn is (SCRUM-258), read off the response
     * header, so Stop can name it. Null until a turn's response arrives. */
    const [serverRunId, setServerRunId] = useState<string | null>(null);
    // Read through a ref so the transport below, which is built once per
    // thread, always calls the caller's latest callback.
    const onThreadKnownRef = useRef(onThreadKnown);
    useEffect(() => {
      onThreadKnownRef.current = onThreadKnown;
    }, [onThreadKnown]);

    /** Whether the generator answered with something to offer. Derived once
     * so the copy and the list cannot disagree about what is on screen. */
    const personalised = generated !== null && generated.length > 0;
    /** The empty state's three answers to "is anything connected" (SCRUM-206).
     *
     * `locked`: known unconnected, OR a signup landing with no answer yet,
     * which is assumed unconnected because it cannot be otherwise. A known
     * connected answer wins over the assumption either way.
     * `checking`: genuinely unknown. After SCRUM-206 the page supplies the
     * answer from the server, so this is only ever a client-side refetch;
     * it shows the control under a checking indicator and claims nothing. */
    const locked = !hasConnectedAccount && (connectionsLoaded || welcome);
    const checking = !connectionsLoaded && !welcome;
    /** A connected user sees only what the generator offered; anyone else
     * sees the locked preview. The connected list is never topped up with
     * the preview: those shapes may need a service this user does not have. */
    const suggestions = hasConnectedAccount ? (generated ?? []) : prompts;
    /** Two on the connect landing, which is about one service; three
     * elsewhere. */
    const suggestionCount = landing ? 2 : 3;

    useEffect(() => {
      if (!hasConnectedAccount || !loadSuggestions) return;
      let live = true;
      void loadSuggestions()
        .then((next) => {
          if (live) setGenerated(next);
        })
        .catch(() => {});
      return () => {
        live = false;
      };
    }, [hasConnectedAccount, loadSuggestions]);

    // The suggestion events (SCRUM-321): shape ids only, never the text, which
    // may name a file in the lowest slot. Shown once per answer.
    useEffect(() => {
      if (!hasConnectedAccount || !generated || generated.length === 0) return;
      posthog.capture(EVENTS.AGENT_SUGGESTION_SHOWN, {
        context: suggestionContext,
        shape_ids: generated.slice(0, suggestionCount).map((s) => s.id),
      });
    }, [hasConnectedAccount, generated, suggestionContext, suggestionCount]);

    const transport = useMemo(
      () =>
        new DefaultChatTransport<PlaygroundMessage>({
          api: "/api/playground/chat",
          // The route answers pre-stream failures with plain JSON, never with
          // stream frames — so they are intercepted here, before the UI-message
          // stream parser ever sees the body. Throwing puts useChat into its
          // error state; a switched-off agent and a spent allowance also flip
          // local state, which replaces the error bubble.
          fetch: async (url, init) => {
            let res: Response;
            try {
              res = await fetch(url, init);
            } catch (err) {
              // An abort is normal (stop(), or unmount cleanup) — pass it
              // through untouched. Anything else is a connection failure and
              // must not surface a raw browser string in the error bubble.
              if (err instanceof DOMException && err.name === "AbortError") {
                throw err;
              }
              throw new Error(GENERIC_ERROR);
            }
            if (res.status === 403) {
              const data = (await res.json().catch(() => null)) as { error?: string } | null;
              // Three refusals here: an approval that is not this user's is
              // an error in this conversation, not an agent that is off. And
              // one names itself: the conversation carries more answered
              // cards than one request may, which opening it again clears.
              if (data?.error === TOO_MANY_ANSWERS_ERROR) throw new Error(TOO_MANY_ANSWERS);
              if (data?.error !== "playground_disabled") throw new Error(GENERIC_ERROR);
              setHidden(true);
              throw new Error("playground_disabled");
            }
            if (res.status === 413) throw new Error(CONVERSATION_TOO_LONG);
            if (res.status === 429) {
              const data = (await res.json().catch(() => null)) as {
                error?: string;
                cap?: number;
              } | null;
              // THREE DIFFERENT REFUSALS SHARE THIS STATUS. The run allowance
              // names itself and carries its cap; that one raises the cap
              // panel. The per-user request limiter in front of every
              // dashboard route answers 429 too, with no cap, and reading it
              // as the allowance told a user who had clicked too fast that
              // they had used all 0 of their runs, with the composer gone.
              // It is a wait, so it says so and leaves the composer alone.
              // And an answer to a card that was not taken names itself: its
              // card cannot be answered again, so it is not told to send
              // anything again.
              if (typeof data?.error === "string" && APPROVAL_NOT_TAKEN_ERRORS.includes(data.error)) {
                throw new Error(APPROVAL_NOT_TAKEN);
              }
              if (data?.error !== "cap_exceeded") throw new Error(RATE_LIMITED);
              setCapState({ cap: typeof data.cap === "number" ? data.cap : 0 });
              throw new Error(CAP_EXCEEDED);
            }
            // 400 / 500 (and anything else non-2xx) land in the chat error
            // state. The thrown message IS the user-facing copy, because the
            // error bubble renders `error.message` verbatim so that the
            // route's own actionable text (e.g. the expired-resume-token
            // stream) survives — a sentinel like "request_failed" would be
            // rendered to the user as-is.
            if (!res.ok) throw new Error(GENERIC_ERROR);
            // The turn that EXHAUSTS the quota says so on its own response,
            // instead of the user discovering it by being refused next time.
            // Absent headers mean "this turn spent nothing" (an approval leg),
            // which must leave the quota state alone rather than reset it.
            const remaining = res.headers.get(RUNS_REMAINING_HEADER);
            const cap = res.headers.get(RUNS_CAP_HEADER);
            if (remaining !== null && cap !== null && Number(remaining) <= 0) {
              setCapState({ cap: Number(cap) });
            }
            // Same headers feed the meter, instantly. Absent headers (an
            // approval leg, or an exempt account that never gets them) leave
            // the meter alone; the status-settled refetch below covers those.
            if (remaining !== null && cap !== null) {
              const capN = Number(cap);
              const remainingN = Number(remaining);
              if (Number.isFinite(capN) && Number.isFinite(remainingN)) {
                setQuota({
                  used: Math.max(0, capN - remainingN),
                  cap: capN,
                  remaining: remainingN,
                });
              }
            }
            // Headers are available the moment the response starts, so the
            // thread is known before the connect control could ever stream in.
            const turnThread = res.headers.get(THREAD_ID_HEADER);
            if (turnThread) {
              setServerThreadId(turnThread);
              onThreadKnownRef.current?.(turnThread);
            }
            setServerRunId(res.headers.get(RUN_ID_HEADER));
            return res;
          },
          // A resumed conversation names the thread it belongs to, so the
          // turn lands in the thread the user is looking at instead of
          // forking a new one. A new conversation sends nothing here and the
          // server derives the id from the session user, which keeps
          // ownership by construction for anything being created.
          //
          // Still one request shape otherwise: a decision on a gated write is
          // the same messages array with one tool part moved to
          // `approval-responded`, which the transport sends by default and the
          // route recognises on arrival.
          //
          // THE RETURNED `body` IS THE WHOLE REQUEST BODY, not a patch. The
          // `body` argument is only the transport's extra-body option, so the
          // default fields (`id`, `messages`, `trigger`, `messageId`) must be
          // restated here or they are silently dropped. An earlier version
          // spread them into the returned CONFIG instead of the body, which
          // sent `{threadId}` alone and 400'd every message posted into a
          // resumed thread — the exact turn the connect round trip ends on.
          prepareSendMessagesRequest: threadId
            ? ({ id, messages, trigger, messageId, body }) => ({
                body: { id, messages, trigger, messageId, ...body, threadId },
              })
            : undefined,
        }),
      [threadId]
    );

    // The answers given on this page and not yet posted, and the rule that
    // reads them. One per mount, so one per conversation: the caller keys
    // this component on the thread.
    const [answerSender] = useState(approvalAnswerSender);

    const {
      messages,
      sendMessage,
      addToolApprovalResponse,
      stop,
      regenerate,
      status,
      error,
    } = useChat<PlaygroundMessage>({
      transport,
      // Seeded with the stored conversation when resuming. The caller keys
      // this component on the thread, so a switch remounts rather than
      // merging two conversations into one list.
      ...(initialMessages && initialMessages.length > 0
        ? { messages: initialMessages }
        : {}),
      // NO `id`, SO EVERY PAGE LOAD IS A NEW CONVERSATION — deliberate, and
      // not the same thing as conversations not being saved. The server now
      // persists every turn, keyed by the conversation id the browser sends;
      // with no `id` here the chat runtime mints a fresh one per mount, so a
      // reload starts a new thread and the previous one stays on disk,
      // complete, addressed by nobody.
      //
      // DO NOT "fix" this by pinning a stable id on its own. A stable id
      // without also loading that thread's messages back into this list gives
      // the user an empty transcript that the assistant nonetheless remembers
      // — invisible context they cannot see, edit, or clear, re-sent and
      // re-billed on every turn. Worse, a thread whose last turn stopped on an
      // approval would come back with a pending decision that is no longer
      // answerable: the suspended run is consumed on first use, and approval
      // ids do not survive a restart by design (see
      // gateway/playground/run-ownership.ts).
      // Restoring a conversation means restoring its messages and handling
      // that state, together, in one change.
      // Recording a decision has to POST it, or the suspended turn never
      // resumes. The rule is the page's own (`approval-answers.ts`): post
      // when no card is still waiting and an answer given here has not been
      // posted, whatever state the step's other calls are in. The runtime
      // asks about a step's gated calls one after another, so a call it has
      // not asked about yet must never hold an answer back.
      sendAutomaticallyWhen: answerSender.shouldSend,
    });

    const streaming = status === "submitted" || status === "streaming";

    // The same rule, asked again whenever nothing is streaming. The chat
    // runtime asks it when an answer is recorded and when a response ends;
    // this covers every other way of arriving at "an answer given here, not
    // posted, nothing streaming", so that state cannot last. Asking takes the
    // answers out of the record, so the two can never both post one, and a
    // post that fails is not tried again on its own.
    useEffect(() => {
      if (!streaming && answerSender.shouldSend({ messages })) void sendMessage();
    }, [streaming, messages, answerSender, sendMessage]);

    /** Stop means stop (SCRUM-258). The run's id is posted to the stop
     * endpoint and the stream is left open: the server ends the run at the
     * next step boundary and the thread receives the stopped card. Aborting
     * the fetch instead would look like a dropped connection, which the
     * server deliberately lets run to completion. With no run id in hand
     * (a response that never arrived) the old abort is all there is. */
    const requestStop = () => {
      if (!serverRunId) {
        void stop();
        return;
      }
      // A refused request (a run id this process no longer recognises after
      // a deploy, a rate limit) falls back to the local abort too, so Stop
      // never silently does nothing.
      void fetch("/api/playground/runs/stop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId: serverRunId }),
      })
        .then((res) => {
          if (!res.ok) void stop();
        })
        .catch(() => void stop());
    };

    // Meter refresh, keyed on the stream settling: fires on mount (status
    // starts settled) and again after every turn, which is what keeps the
    // exempt account honest — its turns carry no quota headers, but each one
    // still counts a run, and only a re-read shows it. Errors leave the last
    // known state on screen rather than blanking a working meter.
    useEffect(() => {
      if (streaming) return;
      let cancelled = false;
      void (async () => {
        try {
          const res = await fetch("/api/playground/quota");
          if (!res.ok || cancelled) return;
          const data = (await res.json()) as {
            runsUsed?: number;
            runsCap?: number | null;
            runsRemaining?: number | null;
          };
          if (typeof data.runsUsed !== "number") return;
          setQuota({
            used: data.runsUsed,
            cap: typeof data.runsCap === "number" ? data.runsCap : null,
            remaining:
              typeof data.runsRemaining === "number" ? data.runsRemaining : null,
          });
        } catch {
          // Best-effort meter: a failed read keeps the previous state.
        }
      })();
      return () => {
        cancelled = true;
      };
    }, [streaming]);

    // `status` is a render snapshot, so two synchronous calls (e.g. two rapid
    // runPrompt clicks) would both pass the streaming guard and fire two
    // overlapping requests — the SDK does not serialize them. This ref closes
    // that window; it is not a turn state machine.
    const busyRef = useRef(false);
    const runExclusive = useCallback(async (fn: () => Promise<void>) => {
      if (busyRef.current) return;
      busyRef.current = true;
      try {
        await fn();
      } finally {
        busyRef.current = false;
      }
    }, []);

    // Abort any in-flight stream on unmount, so navigating away mid-turn
    // doesn't leave the request running and firing no-op state setters.
    useEffect(() => () => void stop(), [stop]);

    // A turn that ends in an error gets no feedback controls. `status` alone
    // can't express this once the next turn clears the error, so the failed
    // message id is remembered.
    useEffect(() => {
      if (status !== "error") return;
      const last = messages[messages.length - 1];
      if (!last || last.role !== "assistant") return;
      setErroredIds((prev) =>
        prev.has(last.id) ? prev : new Set(prev).add(last.id)
      );
    }, [status, messages]);

    // An unresolved write-confirmation owns the conversation: it locks the
    // composer and regenerate until the user approves or denies.
    //
    // Read straight off the tool parts, with no client-side bookkeeping: the
    // chat runtime rewrites the part in place when the decision is recorded,
    // so "already decided" is a state of the conversation rather than
    // something this component has to remember. It is also what makes this
    // correct across a suspended stream, which closes with no `finish` part
    // and therefore gives no other signal that the turn stopped.
    //
    // One thing is remembered, and only until it is posted: an answer given
    // here that has not left the page yet. The step is still the person's
    // until it has, so the conversation stays held for that moment too.
    // Read on every render, not memoized on the messages: the record empties
    // when the answer is posted, which changes no message.
    const cardWaiting = useMemo(() => hasPendingApproval(messages), [messages]);
    const awaitingConfirm = cardWaiting || answerSender.holdsUnposted(messages);

    const send = useCallback(
      (raw: string, options?: RunOptions) => {
        const text = raw.trim();
        if (
          !text ||
          streaming ||
          busyRef.current ||
          capState ||
          hidden ||
          awaitingConfirm
        ) {
          return;
        }
        // NOT gated on having a connected account, deliberately. A user
        // without access gets an honest answer about what the agent cannot do
        // and the connect control stays in the thread. Refusing to send left
        // them typing into a dead box, which reads as broken rather than as
        // blocked.
        // Clear only once the call is actually going out — `runExclusive`
        // drops a re-entrant call, and clearing first would eat the text.
        void runExclusive(async () => {
          setInput("");
          // A skill run names its skill and trigger in the request body
          // (SCRUM-223); the server validates the slug against the catalogue
          // and stamps the run event. An ordinary turn sends no extra body.
          await sendMessage(
            { text },
            options?.skill
              ? { body: { skill: options.skill, skillTrigger: options.skillTrigger ?? "manual", zone: browserZone() } }
              : options?.afterConnectLanding
                ? { body: { afterConnectLanding: true } }
                : undefined
          );
          // A turn has gone out, so a thread list is now stale: a brand new
          // conversation did not exist before this and a resumed one just
          // moved to the top. Fired after the send rather than before, so a
          // refused turn does not put a phantom row in the list.
          onConversationChanged?.();
        });
      },
      [
        streaming,
        capState,
        hidden,
        awaitingConfirm,
        runExclusive,
        sendMessage,
        onConversationChanged,
      ]
    );

    /** A suggestion was picked: the event carries its shape id and position,
     * never its text, then the text is sent as the prompt. A locked preview
     * cannot be picked (its button is disabled), so no event fires for it. */
    const pickSuggestion = useCallback(
      (suggestion: SuggestionItem, position: number) => {
        posthog.capture(EVENTS.AGENT_SUGGESTION_CLICKED, {
          context: suggestionContext,
          shape_id: suggestion.id,
          position,
        });
        send(suggestion.text, landing ? { afterConnectLanding: true } : undefined);
      },
      [send, suggestionContext, landing]
    );

    /** Answer one gated tool call.
     *
     * ⚠️ `approvalId` is passed through EXACTLY as it arrived. It is minted by
     * the server and carries its owner in an HMAC that is verified in constant
     * time, so any client-side rewriting — trimming, re-encoding, splitting off
     * a "cleaner" id, regenerating it — produces a 403 and leaves the user
     * unable to approve their own write. There is deliberately no
     * normalisation step here to be tempted into "fixing".
     *
     * Recording the response rewrites the tool part in place and, once no
     * card is still waiting, posts the whole conversation back (see
     * `sendAutomaticallyWhen`). The answer is noted as given here first:
     * only an answer given on this page is ever posted. `regenerate()` would
     * be wrong here: it drops the agent's last message, destroying the
     * suspended turn. */
    const respondToApproval = useCallback(
      (approvalId: string, approved: boolean) => {
        if (streaming || busyRef.current) return;
        void runExclusive(async () => {
          answerSender.given(approvalId);
          await addToolApprovalResponse({ id: approvalId, approved });
        });
      },
      [streaming, runExclusive, addToolApprovalResponse, answerSender]
    );

    useImperativeHandle(ref, () => ({ runPrompt: send }), [send]);

    // `submitFeedback` (and, transitively, `handleRate`/`handleSendComment`,
    // both passed to every memoized `MessageRow`) must not be recreated on
    // every streamed token just because it reads `messages`/`comments` — those
    // reads only matter at click time, not render time. Track the latest
    // values in refs instead of closing over the state directly, so the
    // callback's identity stays stable across renders (deps: none) while
    // still reading current data at call time.
    const messagesRef = useRef(messages);
    useEffect(() => {
      messagesRef.current = messages;
    }, [messages]);
    const commentsRef = useRef(comments);
    useEffect(() => {
      commentsRef.current = comments;
    }, [comments]);

    const submitFeedback = useCallback((messageId: string, rating: "up" | "down") => {
      const prompt = precedingUserPrompt(messagesRef.current, messageId);
      const comment = commentsRef.current[messageId]?.trim() || undefined;
      setFeedback((prev) => ({ ...prev, [messageId]: "sending" }));
      void (async () => {
        try {
          await fetch("/api/playground/feedback", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ rating, comment, prompt }),
          });
        } catch {
          // Never block the UI on a feedback-submission failure.
        }
        setFeedback((prev) => ({ ...prev, [messageId]: "thanks" }));
      })();
    }, []);

    const handleRate = useCallback(
      (messageId: string, rating: "up" | "down") => {
        if (rating === "down") {
          setFeedback((prev) => ({ ...prev, [messageId]: "down-pending" }));
          return;
        }
        submitFeedback(messageId, "up");
      },
      [submitFeedback]
    );

    const handleCommentChange = useCallback((messageId: string, value: string) => {
      setComments((prev) => ({ ...prev, [messageId]: value }));
    }, []);

    const handleSendComment = useCallback(
      (messageId: string) => submitFeedback(messageId, "down"),
      [submitFeedback]
    );

    const handleRegenerate = useCallback(() => {
      if (streaming || awaitingConfirm) return;
      void runExclusive(() => regenerate());
    }, [streaming, awaitingConfirm, runExclusive, regenerate]);

    /** Where a connect started from this conversation should land on return.
     * With a known thread: back into that exact conversation, which the
     * agent-client resumes and continues. Before the first turn names one
     * (the empty state): the Agent page itself, so connecting still ends in
     * the agent rather than on the connections page. Memoized so the context
     * does not re-render every message row per streamed token. */
    const connectReturn = useMemo(
      () => ({
        // A skill waiting on a connect returns to ITS deep link (SCRUM-223),
        // so the connect callback lands with the skill still named and the
        // run happens then. That is the hop the campaign funnel cannot lose.
        nextPath: pendingSkill
          ? `/dashboard/agent?skill=${encodeURIComponent(pendingSkill.slug)}`
          : serverThreadId
            ? `/dashboard/agent?thread=${encodeURIComponent(serverThreadId)}`
            : "/dashboard/agent",
      }),
      [serverThreadId, pendingSkill]
    );

    /** What each service's DEFAULT account actually granted (SCRUM-106).
     *
     * Built from the accounts this component is ALREADY given rather than
     * from a second fetch, for the reason recorded on the `accounts` prop:
     * one hook instance, one /api/connections request, and a card that cannot
     * disagree with the page hosting it.
     *
     * The DEFAULT account is the right one because tool calls run as it. A
     * non-default account's grant would answer a question nobody asked, and
     * would say "Calendar is missing" about an account the failing call never
     * touched. The first-account fallback covers a row set with no default
     * flagged, where saying nothing is worse than saying something true. */
    const connectGrant = useMemo(() => {
      const scopeStatusByService: Record<
        string,
        ConnectedAccount["scopeStatus"] | undefined
      > = {};
      for (const account of accounts) {
        const existing = scopeStatusByService[account.connectorType];
        if (existing === undefined || account.isDefault) {
          scopeStatusByService[account.connectorType] = account.scopeStatus;
        }
      }
      return { scopeStatusByService };
    }, [accounts]);

    // The placeholder tracks the composer's ACTUAL enablement and nothing
    // else. `disabled` below is `streaming || awaitingConfirm`; connection
    // state is not in it, so it must not be in the placeholder either — an
    // unconnected user is invited to ask, and the agent handles the missing
    // connection in its reply (SCRUM-78, SCRUM-98).
    const placeholder = awaitingConfirm
      ? COMPOSER_PLACEHOLDER_AWAITING_CONFIRM
      : COMPOSER_PLACEHOLDER_READY;

    // The stop card's Continue (SCRUM-234): the fixed continuation for the
    // skill, in this thread, as a skill run. Same send path as everything
    // else, so the guards (streaming, cap, hidden) apply unchanged.
    const runControl = useMemo(
      () => ({
        continueRun: (slug: string) =>
          send(skillContinueMessage(slug), { skill: slug, skillTrigger: "manual" }),
        busy: streaming,
      }),
      [send, streaming]
    );

    // The agent is switched off here: hide the section entirely rather than
    // show a dead chat box. After every hook, because React throws when a
    // render calls fewer of them than the one before it.
    if (hidden) return null;

    const chat = (
      <ConnectReturnContext.Provider value={connectReturn}>
      <ConnectGrantContext.Provider value={connectGrant}>
      <RunControlContext.Provider value={runControl}>
      <div className={style.root}>
          <Conversation className="min-h-0">
            {/* gap-0: the message rows carry their own vertical rhythm now
                (see MessageRow), so the container must not add to it. */}
            <ConversationContent
              className={cn(
                style.content,
                messages.length === 0 && style.contentEmpty
              )}
            >
              {messages.length === 0 && (
                // The agent opens the thread rather than waiting to be
                // addressed: what it does, why it needs access, and the way to
                // grant it, all in the conversation. The connect control is
                // IN here rather than on a card above, because sending someone
                // out of the thread to come back to it is the shape that made
                // setup feel like a cliff.
                <div className={isPage ? "space-y-5" : "space-y-2"}>
                  {/* The page variant's greeting. It replaces the page title
                      and standfirst rather than adding a third line: in this
                      idiom the empty thread IS the heading, and it goes away
                      the moment there is a conversation to read instead. */}
                  {isPage && (
                    <h1 className="font-display text-xl font-bold text-foreground sm:text-2xl">
                      {PAGE_GREETING}
                    </h1>
                  )}
                  {/* THREE STATES (SCRUM-206).

                      Connected: the claim and live prompts. Known
                      unconnected, or a signup landing: the screen's job is
                      one connection, so the lead line and the connect
                      control come first and the prompts stay but LOCKED,
                      because every one of them needs a connection this user
                      does not have, and six live suggestions that all fail
                      read as a product that does not do what it says.

                      Unknown: since the page loads the answer server-side
                      this is only ever a client-side refetch, and Manuel's
                      ruling for it is the control by default under a
                      CHECKING indicator, not a blank and not a claim. The
                      card is click-instrumented; showing it while checking
                      can only log intent from someone who actually clicks
                      it, which is the intent the event is for. The prompts
                      stay live while checking (SCRUM-117): a lock would be
                      a claim, and unknown makes none. */}
                  {connectionsLoaded && hasConnectedAccount && (
                    <p
                      className={cn(
                        "text-muted-foreground",
                        isPage ? "text-sm" : "text-xs"
                      )}
                    >
                      {landing
                        ? connectLandingLine(landing.serviceName)
                        : personalised
                        ? suggestions.slice(0, suggestionCount).length === 1
                          ? "Here is something I can do with what you have connected."
                          : "Here are a few things I can do with what you have connected."
                        : "Ask something about your connected accounts."}
                    </p>
                  )}
                  {/* The connect control LEADS in the unconnected state. The
                      card itself - copy, hrefs, source property - is
                      byte-identical to what SCRUM-112 instrumented; this
                      moves WHERE it sits, never what it is, so the telemetry
                      series stays comparable across the deploy boundary. */}
                  {(locked || checking) && (
                    <div className={isPage ? "space-y-3" : "space-y-2"}>
                      {pendingSkill ? (
                        // The deep link's ask (SCRUM-223): the skill the
                        // user came to run, and the one thing standing
                        // between them and it. The control below returns to
                        // the deep link, so nothing about the intent is lost.
                        <p
                          className={cn(
                            "font-medium text-foreground",
                            isPage ? "text-sm" : "text-xs"
                          )}
                        >
                          {`To run this skill, connect ${pendingSkill.missingServices
                            .map((id) => SERVICES.find((s) => s.id === id)?.name ?? id)
                            .join(" and ")}: ${pendingSkill.title}`}
                        </p>
                      ) : locked ? (
                        <p
                          className={cn(
                            "font-medium text-foreground",
                            isPage ? "text-sm" : "text-xs"
                          )}
                        >
                          {UNCONNECTED_LEAD}
                        </p>
                      ) : (
                        <p
                          className={cn(
                            "flex items-center gap-2 text-muted-foreground",
                            isPage ? "text-sm" : "text-xs"
                          )}
                        >
                          <Spinner aria-label={CHECKING_ACCOUNTS} className="size-3.5" />
                          {CHECKING_ACCOUNTS}
                        </p>
                      )}
                      {locked && (
                        <p
                          className={cn(
                            "font-medium text-foreground",
                            isPage ? "text-sm" : "text-xs"
                          )}
                          data-testid="empty-step-connect"
                        >
                          {UNCONNECTED_STEP_CONNECT}
                        </p>
                      )}
                      <ConnectPart
                        services={connectControlServices(launchedServices)}
                        source="empty_state"
                        reportImpression={locked}
                      />
                      {/* SCRUM-503: the client step, on the page every
                          login lands on, as step 2. It leaves with the empty
                          state once a conversation starts, and the composer
                          stays where it is. */}
                      {isPage && locked && (
                        <>
                          <p
                            className="text-sm font-medium text-foreground"
                            data-testid="empty-step-agent"
                          >
                            {UNCONNECTED_STEP_AGENT}
                          </p>
                          <AddToAgent placement="agent" layout="compact" signedIn heading={false} />
                        </>
                      )}
                      {locked && (
                        <p
                          className={cn(
                            "font-medium text-foreground",
                            isPage ? "text-sm" : "text-xs"
                          )}
                          data-testid="empty-step-ask"
                        >
                          {UNCONNECTED_PROMPTS_CAPTION}
                        </p>
                      )}
                    </div>
                  )}
                  {/* SCRUM-503: connected, there are no numbered steps; the
                      client step still comes before the prompts. Not while
                      checking: the answer decides which of the two places it
                      goes, and mounting it in one and then the other would
                      count one page view twice. */}
                  {isPage && !locked && !checking && (
                    <AddToAgent placement="agent" layout="compact" signedIn />
                  )}
                  {/* Three suggestions, enforced by the top-up above, two
                      arrangements. The panel keeps its pill row. The page
                      stacks them full-width, because these are whole
                      sentences and a nowrap pill scroller hides most of
                      every one of them on the surface where they are the
                      main thing to read. Locked: a real `disabled`, not a
                      styled look-alike, so a click cannot submit, plus the
                      mark and the tooltip so the lock is visible without
                      hovering. */}
                  {isPage ? (
                        <div className="space-y-2">
                          {suggestions.slice(0, suggestionCount).map((prompt, i) => (
                            <Suggestion
                              className="h-auto w-full justify-start whitespace-normal rounded-xl px-4 py-3 text-left text-sm font-normal disabled:cursor-not-allowed disabled:opacity-60"
                              disabled={locked}
                              key={prompt.id}
                              onClick={() => pickSuggestion(prompt, i)}
                              suggestion={prompt.text}
                              title={locked ? LOCKED_PROMPT_TITLE : undefined}
                            >
                              {locked && (
                                <Lock
                                  aria-hidden
                                  className="mr-2 size-3.5 shrink-0 text-muted-foreground"
                                />
                              )}
                              {prompt.text}
                            </Suggestion>
                          ))}
                        </div>
                      ) : (
                        <Suggestions>
                          {suggestions.slice(0, suggestionCount).map((prompt, i) => (
                            <Suggestion
                              className="h-auto py-1 text-[11px] disabled:cursor-not-allowed disabled:opacity-60"
                              disabled={locked}
                              key={prompt.id}
                              onClick={() => pickSuggestion(prompt, i)}
                              suggestion={prompt.text}
                              title={locked ? LOCKED_PROMPT_TITLE : undefined}
                            >
                              {locked && (
                                <Lock
                                  aria-hidden
                                  className="mr-1 size-3 shrink-0 text-muted-foreground"
                                />
                              )}
                              {prompt.text}
                            </Suggestion>
                          ))}
                        </Suggestions>
                      )}
                  {/* The first screen after sign-in (SCRUM-408). Calls to
                      action start Google sign-in directly, so the agreement
                      that used to sit on the login page is said here, where
                      a new account lands. */}
                  {isPage && <SignInConsent verb="using DataToRAG" />}
                </div>
              )}

              <MessageList
                awaitingConfirm={awaitingConfirm}
                busy={streaming}
                comments={comments}
                erroredIds={erroredIds}
                feedback={feedback}
                // `ready` really does mean "the stream closed", including for
                // a turn that suspended on an approval and therefore never
                // emitted a `finish` part — the runtime sets it when the body
                // ends, not when it sees `finish`. Completeness and
                // finishedness are not the same thing here, which is why
                // `awaitingConfirm` is passed alongside.
                lastMessageComplete={status === "ready"}
                messages={messages}
                onCommentChange={handleCommentChange}
                onDecide={respondToApproval}
                onRate={handleRate}
                onRegenerate={handleRegenerate}
                onSendComment={handleSendComment}
                // The confirm card names everyone a call reaches, in full.
                recipientsOf={recipientLines}
                // Closed cards say what they were called with (SCRUM-409).
                summarizeTools
                textSize={style.body}
              />

              {/* A spent allowance raises the cap panel instead, and an agent
                  that is off has already returned null for the whole
                  component, so neither ever reaches this bubble. Keyed on the sentinel rather than on
                  `capState`, which is now also set by a successful turn that
                  merely spent the last run: a genuine failure after that
                  point still deserves a bubble. */}
              {error && error.message !== CAP_EXCEEDED && (
                <div className="mt-5 rounded-2xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                  {errorBubbleText(error)}
                </div>
              )}

              {/* SCRUM-518: the empty state's client step leaves when the
                  conversation starts, before the user has seen anything
                  work. After the first answer in which one of their tools
                  ran, the ask comes back below the conversation and stays
                  until their own agent connects or they close it. */}
              {isPage && <AfterAnswerAgentCard show={answeredWithTool(messages, status === "ready")} />}
            </ConversationContent>
            <ConversationScrollButton />
          </Conversation>

          <div className={style.footer}>
            {capState ? (
              <div className="rounded-lg bg-secondary/40 p-3 text-center">
                <p className="text-xs font-medium text-foreground">
                  {agentCapTitle(capState.cap)}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {AGENT_CAP_BODY}
                </p>
                <div className="mt-2 flex items-center justify-center gap-2">
                  {/* Both exits are links now. The config exit used to scroll
                      to `#setup-wizard`, an id that existed only on the old
                      /dashboard page (and exists nowhere since the wizard
                      retired), so on the Agent route the primary control did
                      nothing at the moment the user had just been refused.
                      `next/link` is correct for both: these are Next pages,
                      unlike the `/auth/*` connect controls, which are Express
                      routes and must stay plain anchors. */}
                  <Link
                    href={AGENT_CAP_PRIMARY_HREF}
                    className={buttonVariants({ size: "sm" })}
                  >
                    {AGENT_CAP_PRIMARY_ACTION}
                  </Link>
                  <Link
                    href={AGENT_CAP_SECONDARY_HREF}
                    className={buttonVariants({ variant: "outline", size: "sm" })}
                  >
                    {AGENT_CAP_SECONDARY_ACTION}
                  </Link>
                </div>
              </div>
            ) : (
              // No `PromptInputBody` wrapper here, deliberately: it renders a
              // `display:contents` div, which removes the BOX but not the
              // ELEMENT, and `InputGroup` derives its entire layout from
              // direct-child `has-[>…]` selectors (`has-[>textarea]:h-auto`,
              // `has-[>[data-align=block-end]]:flex-col`). Behind a wrapper
              // none of them match and the composer collapses to a 32px
              // horizontal row with the textarea and toolbar side by side.
              <PromptInput onSubmit={(message) => send(message.text ?? "")}>
                <PromptInputTextarea
                  className={style.textarea}
                  disabled={streaming || awaitingConfirm}
                  onChange={(e) => setInput(e.target.value)}
                  placeholder={placeholder}
                  value={input}
                />
                <PromptInputFooter>
                  <PromptInputTools />
                  {/* While streaming this control becomes Stop, so it must
                      stay enabled; the send-time guards apply otherwise. */}
                  <PromptInputSubmit
                    disabled={
                      !streaming &&
                      (awaitingConfirm || !input.trim())
                    }
                    onStop={requestStop}
                    status={status}
                  />
                </PromptInputFooter>
              </PromptInput>
            )}
            {/* One glanceable line under the composer (SCRUM-94): a few px of
                footer height, so the thread flexes and the composer stays
                pinned exactly where it was. */}
            <AgentMeter
              quota={quota}
              accounts={accounts}
              accountsLoaded={connectionsLoaded}
            />
          </div>
      </div>
      </RunControlContext.Provider>
      </ConnectGrantContext.Provider>
      </ConnectReturnContext.Provider>
    );

    // The page variant returns the chat and nothing else: no heading, no
    // wrapper, no page chrome. The dashboard widget keeps its section
    // heading, because there it really is one block among several and needs
    // to say which one it is.
    if (isPage) return chat;

    return (
      <div className="mt-8">
        <h2 className="font-display text-base font-bold text-foreground">
          {PANEL_HEADING}
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {PANEL_STANDFIRST}
        </p>
        {chat}
      </div>
    );
  }
);
