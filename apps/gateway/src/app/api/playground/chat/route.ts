import { NextResponse } from "next/server";
import { createUIMessageStreamResponse, type UIMessageChunk } from "ai";
import { handleChatStream } from "@mastra/ai-sdk";
import { db } from "@/lib/db";
import { withRoute } from "@/lib/with-route";
import { getEnv } from "@datatorag-mcp/config";
import { getMastra, DATATORAG_AGENT_ID } from "@/mastra";
import { RUN_ID_CONTEXT_KEY } from "@/mastra/llm-usage";
import {
  APPROVED_CALL_RUNS_KEY,
  APPROVED_CALLS_KEY,
  buildPluginRequestContext,
  DECLINED_CALLS_KEY,
  NEVER_STEPS_ALLOWED_KEY,
  SKILL_RUN_ATTENDED_KEY,
  SKILL_RUN_CONTEXT_KEY,
} from "@/mastra/mcp/client";
import { getSkillBySlug, runAccountsFrom, runClockLine, skillContinueMessage, skillRunMessage, type RunClock, type Skill } from "@/lib/skills";
import { skillRunProviderOptions } from "@/mastra/run-effort";
import { isValidTimezone } from "@/gateway/skills/schedule-time";
import { listConnectedAccounts } from "@/gateway/connected-accounts";
import { accessFor, usableAccounts } from "@/gateway/access/access";
import { CHAT_MAX_STEPS, SKILL_RUN_MAX_STEPS } from "@/mastra/run-steps";
import { CHAT_RUN_TIMEOUT_MS, SKILL_RUN_TIMEOUT_MS } from "@/mastra/run-timeout";
import {
  answersGivenNow, answersToResume, declinedOnLastMessage, deriveThreadId, findApprovalAnswers, MAX_APPROVAL_ANSWERS, MAX_APPROVAL_ID_LENGTH,
  MAX_NEW_APPROVAL_ANSWERS, mintRunId, ownsRunId, withoutHandedOnAnswers, type ApprovalAnswer,
} from "@/gateway/playground/run-ownership";
import {
  APPROVAL_ROOM_FULL_ERROR,
  NO_NEW_ANSWER_ERROR,
  TOO_MANY_ANSWERS_ERROR,
  TOO_MANY_ANSWER_REQUESTS_ERROR,
  RUN_ID_HEADER,
  RUNS_CAP_HEADER,
  RUNS_REMAINING_HEADER,
  THREAD_ID_HEADER,
} from "@/gateway/playground/quota-headers";
import { STOP_REASON } from "@/mastra/user-stop";
import { setThreadTitleIfEmpty, userOwnsThread } from "@/gateway/playground/threads";
import { threadTitle } from "@/gateway/playground/thread-title";
import {
  trackAgentRun,
  trackPlaygroundMessage, trackPlaygroundCapHit, trackPlaygroundConfirm,
  trackPlaygroundRunCeilingHit,
  trackPlaygroundRunEnded,
} from "@/gateway/track";
import { planLimits, RUN_SOFT_CEILING } from "@/gateway/billing/plans";
import {
  isRunTokenCeilingError,
  RUN_CEILING_MESSAGE,
  runTokensUsed,
} from "@/mastra/run-token-budget";
import { capExempt, claimAgentRun, refundAgentRun } from "@/gateway/usage/period";
import { eq } from "drizzle-orm";
import { users } from "@datatorag-mcp/db";
import { logAndGenericError } from "@/lib/errors";
import { withKeepalive } from "./keepalive";
import { runReasoningTokensUsed, runUsage } from "@/mastra/run-token-budget";
import { recordRunUsage } from "@/gateway/usage/run-usage";
import { costUsd } from "@/gateway/usage/model-prices";
import {
  answerRequestStarted, approvalAnswered, kindOfRun, runEnded, runStarted, runStep, skillOfRun, takeApproval, wasApprovalAnswered,
  type ApprovalTake, type RunLimit,
} from "@/gateway/playground/run-registry";
import { MAX_CHAT_MESSAGES, readChatBody } from "./read-body";

/**
 * The playground chat turn.
 *
 * The whole loop — history, tool calls, the pause at a write, the resume after
 * the user decides — belongs to the agent runtime now. What is left here is
 * the part that is ours and cannot be delegated: who the caller is, whether
 * they may spend a turn, whether they may approve the run they are pointing
 * at, and what we count.
 *
 * There is no resume endpoint and no resume token. A decision on a gated write
 * comes back as an ordinary chat request whose last assistant message carries
 * the answer inline; the runtime notices and resumes instead of starting a new
 * turn. That is why the ownership check below is on this one path rather than
 * on a separate route — there is no separate route to put it on.
 */

/** Mastra's output protocol, which is NOT this app's AI SDK version.
 *
 * The app is on the v7 client line. `v6` here names the protocol the agent
 * runtime EMITS, and it is the only choice: the runtime has no v7 emitter, and
 * the parameter accepts nothing else. It is also the choice we want. On v5 an
 * approval arrives only as a custom data part; v6 additionally emits a native
 * `tool-approval-request`, which is precisely what let the hand-rolled
 * approval protocol this replaced be deleted rather than ported.
 *
 * The two lines interoperate: every chunk type the runtime emits has an
 * identical field set in both SDK versions, and v7's part vocabulary is a
 * superset of v6's — the approval parts differ only by optional additive
 * fields. So this is not a leftover to clean up. DO NOT "fix" it to 'v7'; that
 * is not a value this parameter accepts, and changing it to 'v5' silently
 * removes the native approval part the client binds to. When a release ships a
 * v7 emitter, this one string flips. */
const MASTRA_STREAM_VERSION = "v6" as const;

/** Chunk types that are protocol bookkeeping rather than assistant output.
 *
 * Feeds one decision: whether a turn that failed had already produced anything
 * real, and therefore whether it should be refunded. `start` in particular is
 * enqueued the instant the stream opens, before the model has been called, so
 * counting it would disable the refund entirely.
 *
 * Written as a total `Record` over the chunk union rather than a `Set` of
 * exclusions, and deliberately so: a `Set` only type-checks what is put INTO
 * it and cannot notice a union member nobody listed, so an SDK upgrade adding
 * a bookkeeping chunk would fall through as "content" and quietly disable the
 * refund. The `Record` fails `tsc` on both an added and a removed variant.
 * That guarantee has already been cashed in once, on the last SDK major.
 *
 * `data-*` chunks — including the runtime's own `data-tool-call-approval` —
 * land on the type's `data-${string}` index signature and need no entry, hence
 * the `=== true` test at the call site rather than a truthiness check. */
const NON_CONTENT_CHUNK_TYPES: Record<UIMessageChunk["type"], boolean> = {
  // Protocol bookkeeping — never real assistant output.
  start: true,
  "start-step": true,
  "finish-step": true,
  finish: true,
  abort: true,
  "message-metadata": true,
  error: true,
  // Real content: text, tool activity, sources, files.
  "text-start": false,
  "text-delta": false,
  "text-end": false,
  // Reasoning is forwarded to the client since SCRUM-262, but for the
  // refund gate it is the model's working, not an answer: a turn that
  // thinks and then fails before any text or tool output delivered nothing
  // the user asked for, and is refunded exactly as it was before reasoning
  // travelled. The gate's meaning does not change because more is shown.
  "reasoning-start": true,
  "reasoning-delta": true,
  "reasoning-end": true,
  "reasoning-file": true,
  custom: false,
  "tool-input-start": false,
  "tool-input-delta": false,
  "tool-input-available": false,
  "tool-input-error": false,
  "tool-approval-request": false,
  "tool-approval-response": false,
  "tool-output-available": false,
  "tool-output-error": false,
  "tool-output-denied": false,
  "source-url": false,
  "source-document": false,
  file: false,
};

/* -------------------------------------------------------------------------- */
/* Stream instrumentation                                                      */
/* -------------------------------------------------------------------------- */

/** What the route knows about the turn that the stream itself does not:
 * whether it is a skill run and what its step budget is (SCRUM-234). */
type RunShape = { skill: string | null; stepCap: number };

type StreamTaps = {
  /** First chunk of real assistant output — the refund gate. */
  onDelivered: () => void;
  /** A write was gated and is now waiting on the user. */
  onApprovalShown: () => void;
  /** The stream died. Receives the error; returns the text to send on. */
  onFailure: (err: unknown) => string;
  /** Whether the run's token ceiling has refused a model call (SCRUM-243).
   * The runtime reports that refusal as an ordinary `error` chunk, not as a
   * rejection, so the stream wrapper has to ask rather than catch. */
  ceilingStopped: () => boolean;
  /** The stream ended, cleanly or not. Fires once. */
  onClosed?: () => void;
  /** One model call started (SCRUM-254): the run's record counts it. */
  onStep: () => void;
  /** How the run ended, for the record. Fires once, viewer or no viewer,
   * with the step count and whether the viewer had left (SCRUM-255). */
  onEnd: (end: RunEnd, at: { steps: number; viewerLeft: boolean }) => void;
  /** The run's summary line for the thread (SCRUM-257), or null when the
   * run produced no usage to summarise. Asked once, at the finish. */
  summary: () => RunSummaryData | null;
};

type RunSummaryData = { steps: number; weightedTokens: number; costUsd: number | null; model: string };

type RunEnd = { state: "completed" | "failed" } | { state: "stopped"; limit: RunLimit };

/** Wraps the runtime's stream so the route can count what went past and notice
 * a failure, without owning the loop that produced it.
 *
 * This no longer meters tool calls. It used to, and the reason it stopped is
 * that a chunk carries a tool NAME and nothing else: no connector, no account,
 * no duration. Metering moved to the tool's own `execute` wrapper, which has
 * all three. What survives here is the property that made the old placement
 * defensible in the first place, and it survives for free: a gated write that
 * the user declines never executes, so it is never counted. */
function instrumentStream(
  source: ReadableStream<UIMessageChunk>,
  taps: StreamTaps,
  run: RunShape
): ReadableStream<UIMessageChunk> {
  const reader = source.getReader();
  let delivered = false;
  // SCRUM-234: a stop is a notice, never silence. The stream is watched for
  // the two shapes a cap leaves, and one data part goes into the thread
  // before the stream closes so the client can say which limit, how many
  // steps completed, and offer Continue. A step is one `start-step`.
  let steps = 0;
  let lastContent: "none" | "tool" | "text" = "none";
  // A turn that stopped for an approval stopped for the user, not for a cap:
  // the confirm card is its notice, and no stop card belongs beside it.
  let approvalRequested = false;
  // One notice per run, whichever path carried the ceiling.
  let sizeNoticed = false;
  // One end per run, whichever path carried it (SCRUM-254).
  let ended = false;
  let viewerLeft = false;
  const end = (how: RunEnd) => {
    if (ended) return;
    ended = true;
    taps.onEnd(how, { steps, viewerLeft });
  };
  // SCRUM-258: the runtime reports the user's stop as a tripwire data part
  // carrying the stop reason; the finish that follows is theirs, not a cap's.
  let userStopped = false;
  // The run passed its time limit. The runtime says so with an `abort` chunk
  // and then sends an ordinary `finish`, which must not read as an ending.
  let timedOut = false;
  const stoppedPart = (limit: "steps" | "size" | "user"): UIMessageChunk =>
    ({
      type: "data-run-stopped",
      data: { limit, steps, cap: limit === "steps" ? run.stepCap : null, skill: run.skill },
    }) as UIMessageChunk;

  /** Everything the route learns from one chunk, and what goes on to the
   * client because of it: the chunk itself, preceded by a stop notice when
   * the chunk is the shape a cap leaves. Shared by the live path and the
   * drain after a disconnect, so the record is the same either way. */
  const observe = (chunk: UIMessageChunk): UIMessageChunk[] => {
    const out: UIMessageChunk[] = [];
    if (!delivered && NON_CONTENT_CHUNK_TYPES[chunk.type] !== true) {
      delivered = true;
      taps.onDelivered();
    }
    if (chunk.type === "tool-approval-request") {
      taps.onApprovalShown();
      approvalRequested = true;
    }
    if (chunk.type === "start-step") {
      steps += 1;
      taps.onStep();
    }
    if (chunk.type === "tool-output-available" || chunk.type === "tool-output-error") {
      lastContent = "tool";
    } else if (chunk.type === "text-start" || chunk.type === "text-delta") {
      lastContent = "text";
    }
    if (chunk.type === "finish") {
      // SCRUM-257: one line under the run saying what it cost, ahead of any
      // stop notice and of the finish itself.
      const summary = taps.summary();
      if (summary) out.push({ type: "data-run-summary", data: summary } as UIMessageChunk);
    }
    if (chunk.type === "data-tripwire") {
      const data = (chunk as { data?: { reason?: unknown } }).data;
      if (data?.reason === STOP_REASON) userStopped = true;
    }
    if (chunk.type === "abort") {
      // The run's time limit is the only signal the runtime is given, so an
      // abort is always it. It is a failure like any other: the thread gets an
      // error in place of a chunk the client would read as a quiet end.
      timedOut = true;
      end({ state: "failed" });
      out.push({ type: "error", errorText: taps.onFailure(new Error("the run passed its time limit")) });
      return out;
    }
    if (chunk.type === "finish" && !timedOut) {
      // A turn that ends right after a tool result, with no assistant text
      // after it, is the shape a step cap leaves (the runtime reports the
      // finish as tool calls). A finished turn ends in prose. A turn the
      // user stopped ends at the boundary the processor aborted at, which
      // looks like the cap shape, so it is named first (SCRUM-258).
      const reason = (chunk as { finishReason?: string }).finishReason;
      if (userStopped) {
        out.push(stoppedPart("user"));
        end({ state: "stopped", limit: "user" });
      } else if (
        !approvalRequested &&
        (reason === "tool-calls" || (lastContent === "tool" && reason !== "error"))
      ) {
        out.push(stoppedPart("steps"));
        end({ state: "stopped", limit: "steps" });
      } else {
        end({ state: "completed" });
      }
    }
    // SCRUM-243: this is the path the ceiling really takes. The runtime
    // catches the refusal inside its own stream, asks `onError` for the
    // text, and hands it on as an ordinary error chunk; the read never
    // throws. The route learns it was the ceiling from the hook that named
    // it, not from the chunk, and puts the notice in front of the text.
    if (chunk.type === "error") {
      if (taps.ceilingStopped()) {
        if (!sizeNoticed) {
          sizeNoticed = true;
          out.push(stoppedPart("size"));
        }
        end({ state: "stopped", limit: "size" });
      } else {
        end({ state: "failed" });
      }
    }
    out.push(chunk);
    return out;
  };

  const endOnReadFailure = (err: unknown) => {
    // The size ceiling refuses the NEXT model call, so the run really did
    // stop at a step boundary with everything before it delivered.
    if (isRunTokenCeilingError(err)) end({ state: "stopped", limit: "size" });
    else end({ state: "failed" });
  };

  /** Says the stream has ended, once, whichever path ends it: the stream is
   * done, reading it threw, something thrown while a chunk was observed
   * ended the response, or the caller left and the rest was read to its
   * end. */
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    taps.onClosed?.();
  };

  /** SCRUM-254: the viewer left. The run does not stop for that, and the
   * runtime persists what it produces only if someone keeps reading, so the
   * rest of the stream is read here to the end, observed for the record and
   * sent nowhere. Cancelling the runtime's reader instead would make the
   * answer to "did the run finish" depend on a browser tab. */
  const drain = async () => {
    try {
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
        observe(result.value);
      }
      end({ state: "completed" });
    } catch (err) {
      endOnReadFailure(err);
    } finally {
      close();
    }
  };

  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      try {
        let result;
        try {
          result = await reader.read();
        } catch (err) {
          // The notice belongs in the thread beside the error text.
          if (isRunTokenCeilingError(err) && !sizeNoticed) {
            sizeNoticed = true;
            controller.enqueue(stoppedPart("size"));
          }
          endOnReadFailure(err);
          controller.enqueue({ type: "error", errorText: taps.onFailure(err) });
          controller.close();
          close();
          return;
        }
        if (result.done) {
          end({ state: "completed" });
          controller.close();
          close();
          return;
        }
        for (const chunk of observe(result.value)) controller.enqueue(chunk);
      } catch (err) {
        // Anything thrown here ends the response, so the end is said here
        // too. With the caller gone, the rest of the stream is being read to
        // its end by `drain`, and the end is said there.
        if (!viewerLeft) close();
        throw err;
      }
    },
    cancel() {
      viewerLeft = true;
      void drain();
    },
  });
}

/** The text of the first user message in the posted conversation, for the
 * title. Reads the same wire shape the client sends: parts carrying text, with
 * a flat `content` string as the older fallback. Returns null when there is
 * nothing readable, and the caller then leaves the thread for the date
 * fallback rather than inventing a label. */
function firstUserMessageText(messages: unknown[]): string | null {
  for (const message of messages) {
    const m = message as { role?: unknown; parts?: unknown; content?: unknown };
    if (m?.role !== "user") continue;
    if (Array.isArray(m.parts)) {
      const text = m.parts
        .filter(
          (p): p is { type: string; text: string } =>
            typeof p === "object" &&
            p !== null &&
            (p as { type?: unknown }).type === "text" &&
            typeof (p as { text?: unknown }).text === "string"
        )
        .map((p) => p.text)
        .join(" ");
      if (text.trim() !== "") return text;
    }
    if (typeof m.content === "string" && m.content.trim() !== "") {
      return m.content;
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* The route                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Is this turn a SKILL RUN (SCRUM-223)? Two things must both hold: the body
 * names a published slug, AND the turn being submitted is that skill's own
 * run message, byte for byte, as the catalogue composes it. The second half
 * is what keeps the no-gates policy scoped to skills: a caller who sends a
 * valid slug beside arbitrary text gets an ordinary gated turn, not a
 * background run. Attribution follows the same rule, so a skill event can
 * only ever describe a real skill run.
 */
async function skillRunTurn(messages: unknown[], slug: unknown, viewer: string): Promise<Skill | null> {
  if (typeof slug !== "string") return null;
  // The viewer's own version wins the slug (SCRUM-226), so a user who forked
  // a skill runs their fork, and the exact-message check is against it.
  const skill = await getSkillBySlug(slug, viewer);
  if (!skill) return null;
  const last = messages[messages.length - 1] as
    | { role?: unknown; parts?: unknown }
    | undefined;
  if (!last || last.role !== "user" || !Array.isArray(last.parts)) return null;
  // Byte for byte means the WHOLE turn: every part is a text part with a
  // string body. A file part or a typeless part beside the exact text is
  // not the catalogue's message and gets the ordinary gated turn.
  const parts = last.parts as unknown[];
  const allText = parts.every(
    (p) =>
      typeof p === "object" &&
      p !== null &&
      (p as { type?: unknown }).type === "text" &&
      typeof (p as { text?: unknown }).text === "string"
  );
  if (!allText || parts.length === 0) return null;
  const text = (parts as Array<{ text: string }>).map((p) => p.text).join("");
  // The message carries the user's accounts (SCRUM-240), recomputed here
  // from the same rows the seed read. An account connected between the page
  // load and the submit makes the texts differ, and the turn runs as an
  // ordinary gated turn: the safe side. The continuation Continue sends
  // after a stop (SCRUM-234) is a skill run too: same slug, a fixed text, so
  // the resumed run keeps the no-gates policy under a fresh run id.
  const accounts = runAccountsFrom(await usableAccounts(await listConnectedAccounts(db, viewer), accessFor(db, viewer)));
  const isRun = text === skillRunMessage(skill, accounts) || text === skillContinueMessage(skill.slug);
  return isRun ? skill : null;
}

/**
 * The skill run an approval answer resumes, or null when it resumes an
 * ordinary run.
 *
 * Read from this process's own record of the run, made when the run was
 * claimed, and never from the request: the answer carries no skill, and one
 * it did carry would be the browser's word. The answers have already passed
 * the ownership gate, and the thread is the session user's own.
 *
 * The runtime resumes with the one context the route hands it, so the leg
 * is a skill run's only when every answer in the request, as it was posted,
 * is for the one run this thread's record names as a skill run. That is
 * every answer the runtime could act on, one handed on by an earlier request
 * and one left on an earlier message included. The runtime is handed fewer
 * (`withoutHandedOnAnswers` takes out the ones it was handed before and the
 * ones on earlier messages), and the leg is still read from them all, as
 * the ownership gate reads them. Anything else, a second run in the
 * request or a record that is gone, is the ordinary gated leg. A request
 * that answers two of the user's runs is not refused; it is ordinary.
 *
 * It reads the answers and keeps nothing: which calls they approve, and that
 * they have been handed on, is the route's own to say, once, for every leg.
 */
async function resumedSkillRun(
  viewer: string,
  threadId: string,
  answers: readonly ApprovalAnswer[]
): Promise<{ skill: Skill; slug: string; runId: string } | null> {
  const runId = answers[0]?.runId;
  if (runId === undefined || answers.some((answer) => answer.runId !== runId)) return null;
  const slug = skillOfRun(threadId, runId);
  if (slug === null) return null;
  // The skill as the viewer has it now, for its step limit and effort. One
  // they can no longer see leaves an ordinary leg.
  const skill = await getSkillBySlug(slug, viewer);
  if (!skill) return null;
  return { skill, slug, runId };
}

/**
 * The stream, with the calls the person declined said to the page.
 *
 * One `tool-output-denied` chunk for each, right after the response's
 * opening chunk, so the page's chat runtime moves that call's card from
 * answered to declined (`declinedOnLastMessage` says why the route has to).
 * A declined call is never dispatched, whatever the rest of the response
 * goes on to do, so saying it first is always true. With nothing declined
 * the stream is handed back untouched.
 */
function sayingDeclined(source: ReadableStream<UIMessageChunk>, declined: readonly string[]): ReadableStream<UIMessageChunk> {
  if (declined.length === 0) return source;
  const chunks = declined.map((toolCallId) => ({ type: "tool-output-denied", toolCallId }) as UIMessageChunk);
  let said = false;
  return source.pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(chunk, controller) {
        if (said) return controller.enqueue(chunk);
        said = true;
        // After the opening chunk when there is one, since that is what
        // names the message the page applies the rest to.
        if (chunk.type === "start") controller.enqueue(chunk);
        for (const denied of chunks) controller.enqueue(denied);
        if (chunk.type !== "start") controller.enqueue(chunk);
      },
    })
  );
}

/**
 * The tool calls the user approved in this request, by call id.
 *
 * From the answers this request took: ones it carries, which have passed
 * the ownership gate, and which no other request took first. Of those, one
 * that says yes (exactly `true`), on a part that names the same call its
 * approval id names. An approval counts once: the tools take a call's id
 * out of this set as they dispatch it.
 */
function approvedCallsIn(taken: readonly ApprovalAnswer[]): Set<string> {
  const approved = new Set<string>();
  for (const answer of taken) {
    if (answer.approved && answer.toolCallId !== null) approved.add(answer.toolCallId);
  }
  return approved;
}

/**
 * The runs each approved call was approved under in this request, by call
 * id.
 *
 * From the same answers as {@link approvedCallsIn}, for the same calls. An
 * approval id is a run id and a call id, and the run id is one the
 * ownership gate has passed as the user's own. The tools dispatch a call at
 * most once, and a call is its run and its id, so they are told the run
 * beside the call. A call id approved under two runs in one request names
 * both.
 */
function approvedCallRunsIn(taken: readonly ApprovalAnswer[]): Map<string, Set<string>> {
  const runs = new Map<string, Set<string>>();
  for (const answer of taken) {
    if (!answer.approved || answer.toolCallId === null) continue;
    runs.set(answer.toolCallId, (runs.get(answer.toolCallId) ?? new Set<string>()).add(answer.runId));
  }
  return runs;
}

/**
 * The tool calls the user declined in this request, by call id.
 *
 * From every answer in the request that the runtime would act on, taken by
 * this request or not, on its last message or an earlier one: one that does
 * not say yes, on a part that names the same call its approval id names. A
 * no stays a no, so an answer posted again with a later one declines its
 * call again.
 */
function declinedCallsIn(answers: readonly ApprovalAnswer[]): Set<string> {
  const declined = new Set<string>();
  for (const answer of answers) {
    if (!answer.approved && answer.toolCallId !== null) declined.add(answer.toolCallId);
  }
  return declined;
}

/** The messages with the clock line appended to the last user text part
 * (SCRUM-242). The turn was recognised as a skill run before this, so the
 * last message is known to be all text parts. Nothing is mutated. */
function withRunClock(messages: unknown[], clock: RunClock): unknown[] {
  const last = messages[messages.length - 1] as { parts: Array<{ type: string; text: string }> };
  const parts = last.parts.map((p) => ({ ...p }));
  const tail = parts[parts.length - 1]!;
  tail.text = `${tail.text}\n\n${runClockLine(clock)}`;
  return [...messages.slice(0, -1), { ...last, parts }];
}

// POST /api/playground/chat — one capped, streaming playground turn. The same
// endpoint answers a gated write: the decision rides in on the messages array.
export const POST = withRoute(async (userId, request) => {
  const env = getEnv();
  if (!env.ANTHROPIC_API_KEY) {
    return NextResponse.json({ error: "playground_disabled" }, { status: 403 });
  }

  // Refused before anything is looked up or claimed, so it costs no run.
  const tooLarge = () => NextResponse.json({ error: "conversation_too_large" }, { status: 413 });
  const read = await readChatBody(request);
  if (read.tooLarge) return tooLarge();
  const body = read.body as {
    messages?: unknown; id?: unknown; trigger?: unknown; threadId?: unknown;
    skill?: unknown; skillTrigger?: unknown; zone?: unknown; afterConnectLanding?: unknown;
  } | null;
  const messages = body?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return NextResponse.json({ error: "Bad request" }, { status: 400 });
  }
  if (messages.length > MAX_CHAT_MESSAGES) return tooLarge();

  /* A SKILL RUN (SCRUM-223). The client names the published skill this turn
   * executes; the slug is validated against the one catalogue here, and a
   * slug the catalogue does not know is dropped rather than echoed, so the
   * run event can never claim a skill that does not exist. `trigger` is who
   * started it (SCRUM-225): only the two known values are accepted. Both are
   * attribution and a policy switch, never content: the message the model
   * sees is in `messages` like any other turn. The client sends the trigger
   * under `skillTrigger` because `trigger` already means something else on
   * this body (the AI SDK's submit/regenerate). */
  const seededSkill = await skillRunTurn(messages, body?.skill, userId);
  const seededSlug = seededSkill ? (body!.skill as string) : null;
  const skillTrigger =
    seededSlug && (body?.skillTrigger === "manual" || body?.skillTrigger === "scheduled")
      ? body.skillTrigger
      : undefined;

  /* THE CLOCK (SCRUM-242). A skill run is handed the time it started and the
   * user's zone, because nothing else tells it the date: no tool returns the
   * time and the system prompt carries none (it is the cached prefix). The
   * match above is on the text the client sent; the line goes on AFTER it,
   * with this server's time, so a browser's clock decides nothing and the
   * zone is only ever an IANA name this process can format in. */
  const zone =
    seededSlug && typeof body?.zone === "string" && isValidTimezone(body.zone) ? body.zone : null;
  const runMessages = seededSlug ? withRunClock(messages, { now: new Date(), zone }) : messages;

  /* WHICH CONVERSATION THIS TURN BELONGS TO.
   *
   * Two paths, and the split is forced rather than stylistic.
   *
   * A NEW conversation derives its id server-side from the session user, so a
   * caller cannot write into a thread it does not own: the id it would need is
   * not something it can supply. That is ownership by construction and it stays.
   *
   * RESUMING an existing one cannot work that way. The derivation is a one-way
   * hash, so the client id behind a stored thread is unrecoverable, and a
   * resumed turn must land in the SAME thread the user is looking at or it
   * silently forks a new one. So a resumed turn names its thread and we prove
   * ownership through the same gate the read routes use, once, before any work
   * or spend happens. An id that is not this user's is refused as not found,
   * exactly as reading it would be: answering differently here would turn the
   * chat endpoint into the existence oracle the read routes are careful not to
   * be. */
  const namedThread =
    typeof body?.threadId === "string" && body.threadId !== ""
      ? body.threadId
      : null;
  if (namedThread && !(await userOwnsThread(userId, namedThread))) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const threadForTurn =
    namedThread ??
    deriveThreadId(userId, typeof body?.id === "string" ? body.id : "");

  // NOTE what is NOT read off the body: `runId` and `resumeData`. The runtime
  // accepts both and resumes whatever they name, so forwarding a client's copy
  // would hand any caller a direct resume primitive. Everything below is
  // constructed here.
  const trigger = body?.trigger === "regenerate-message" ? "regenerate-message" : "submit-message";

  /* THE OWNERSHIP GATE.
   *
   * The runtime resumes a suspended run on the strength of the run id alone —
   * it does not compare that run against the caller. Verified by running it:
   * a second user replaying another user's approval id caused the FIRST
   * user's suspended write to execute on a real MCP server, and that server's
   * own execution log says so. `route.ownership.test.ts` keeps the
   * reproduction alongside the proof that this gate stops it.
   *
   * The check is a pure function of the id and the session user because the id
   * carries its owner in an HMAC (see `mintRunId`). It needs no storage read,
   * so it cannot fail open on a slow or unavailable store, and it rejects
   * before the runtime is handed anything at all.
   *
   * All-or-nothing on purpose: one unowned target rejects the request rather
   * than being dropped from it. A partially honoured approval batch would be a
   * much harder thing to reason about later than a refusal. */
  const approvals = findApprovalAnswers(messages);
  // The answers the runtime will act on: the ones it tries to resume a
  // waiting call for. None on any turn that is not an answer, whatever its
  // history still carries.
  const answers = answersToResume(messages, trigger);
  // The answers this request gives: of those, the ones on its last message.
  // They are the only ones it takes, approves a call from, and hands the
  // runtime (`answersGivenNow` says why). An answered card on an earlier
  // message is left from a run the person has moved past. It is still read
  // with the rest wherever every answer is: for whose it is, for the count
  // of all answers, for what kind of leg this is, and for a call it declines.
  const givenNow = answersGivenNow(messages, trigger);
  // A request that answers a card carries at most MAX_APPROVAL_ANSWERS
  // answers, yes and no alike, counted over the whole posted conversation:
  // the ones an earlier request already handed on, which the page carries
  // again until their step is over, as much as the new ones. One that
  // carries more is refused whole, before any answer in it is checked,
  // before the record of answers handed on is read, and before the run they
  // name is looked up.
  //
  // The count is taken of a request that answers a card. A new message from
  // the person is a fresh turn, and the answered cards its history still
  // carries are answers to nothing, so they are not counted and the turn
  // goes on. The refusal says it is the count, which the sender already
  // knows. It says nothing of whose the answers are, since none has been
  // checked yet, and it is reached only for a conversation that is the
  // sender's own.
  const tooManyAnswers = () => NextResponse.json({ error: TOO_MANY_ANSWERS_ERROR }, { status: 403 });
  if (answers.length > 0 && approvals.length > MAX_APPROVAL_ANSWERS) {
    console.warn(
      `[playground] rejected a request carrying ${approvals.length} approval answers, over the limit of ${MAX_APPROVAL_ANSWERS}`
    );
    return tooManyAnswers();
  }
  // An approval that is not the user's refuses the request, on a new message
  // as much as on an answer. An id longer than any this process issues is
  // not one of ours either, and is refused the same way, before it is
  // hashed, compared, or kept.
  const refuse = () => NextResponse.json({ error: "approval_not_found" }, { status: 403 });
  const foreign = approvals.filter(
    (target) => target.approvalId.length > MAX_APPROVAL_ID_LENGTH || !ownsRunId(userId, target.runId)
  );
  if (foreign.length > 0) {
    console.warn(
      `[playground] rejected ${foreign.length} approval(s) not owned by the session user`
    );
    return refuse();
  }

  // An approval decision continues the turn the user already paid for, so it
  // claims nothing. It is one exactly when the runtime takes its resume path
  // (`answersToResume` is the runtime's own reading). Every other request
  // that makes the model run is a fresh turn, and is counted as one below.
  const isApprovalLeg = answers.length > 0;

  /* WHAT THIS LEG IS A LEG OF. A fresh turn is a skill run when it was seeded
   * as one above. An approval answer carries no skill, and a skill it did
   * carry would be the browser's word, so the run it resumes is read from
   * this process's own record of that run. From here on `skillRun` and
   * `skillSlug` are the leg's, whichever way they were learned. */
  const resumed = isApprovalLeg ? await resumedSkillRun(userId, threadForTurn, answers) : null;
  const skillRun = seededSkill ?? resumed?.skill ?? null;
  const skillSlug = seededSlug ?? resumed?.slug ?? null;

  /* A REQUEST WITH NO ANSWER LEFT TO TAKE. A request that answers a card,
   * and whose every answer on its last message another request took first,
   * approves nothing, and the run those answers name is the other request's
   * to resume. So does one that ends on a message of the agent's with no
   * answer on it, whatever answered cards sit on its earlier messages: it
   * gives no answer. Either hands the runtime nothing and is answered here.
   * It starts no run, claims none, takes no place among the user's answer
   * requests in flight, and is not read as a new turn. For an answer leg
   * nothing from here to the take below waits, so what is read here is what
   * the take finds. */
  const alreadyAnswered = () => NextResponse.json({ error: NO_NEW_ANSWER_ERROR }, { status: 409 });
  /** The answers this request gives that no request has taken: neither on
   * record nor held. A read of the record, which takes nothing. */
  const notSeen = givenNow.filter((answer) => !wasApprovalAnswered(answer.approvalId));
  if (isApprovalLeg && notSeen.length === 0) return alreadyAnswered();

  /* AN ANSWER LEG GIVES FEW ANSWERS THE RECORD HAS NOT SEEN. The page posts
   * each answer when it is given, so its request gives one, and more only
   * when the record no longer holds answers of the step being answered. An
   * answered card on an earlier message is not among them, however many
   * there are: it is not taken. A request over MAX_NEW_APPROVAL_ANSWERS is
   * refused whole, as one over the count of all answers is and with the
   * same words. It is decided from the same read as the check above, with
   * no wait between it and the take, so a request that goes on takes no
   * more than this many, and one refused here has taken nothing, holds
   * nothing, and has no place in flight. */
  if (notSeen.length > MAX_NEW_APPROVAL_ANSWERS) {
    console.warn(
      `[playground] rejected a request giving ${notSeen.length} new approval answers, over the limit of ${MAX_NEW_APPROVAL_ANSWERS}`
    );
    return tooManyAnswers();
  }

  // Quota headers ride on the streaming response; an approval leg claims
  // nothing and so reports nothing, leaving the client's notion of the quota
  // untouched rather than resetting it.
  //
  // The thread id rides on EVERY turn, because the first turn of a new
  // conversation is exactly when the client does not know it — and the inline
  // Connect control needs it to route the OAuth round trip back here.
  const quotaHeaders: Record<string, string> = {
    [THREAD_ID_HEADER]: threadForTurn,
  };
  /** Runs spent in the period after this turn's claim. Reported on `agent_run`
   * so the allowance is readable from the event stream alone. */
  let runsUsed = 0;

  // An answer leg claims no run. What it reports is decided below, once it
  // is known to have taken an answer.
  if (!isApprovalLeg) {
    // A PERIOD allowance, not a lifetime one. The counter this replaces was a
    // lifetime column explicitly excluded from billing, which was the right
    // shape for a buried demo and the wrong one for a metered surface: it
    // could only ever run out, never refill.
    // Internal accounts are counted but never refused. Dogfooding is the only
    // sustained use this surface has, so a live allowance would interrupt our
    // own testing long before it ever met a customer. See `capExempt` for why
    // that predicate is safe for skipping a cap and unsafe for anything else.
    //
    // PLAN-AWARE (SCRUM-84): the allowance comes from planLimits, so a Pro
    // subscriber gets the allowance they paid for. This route was plan-blind
    // once, which shipped Pro capped at the free allowance — the plan read is
    // one indexed row and is what keeps the promise on the pricing page's
    // side of true. Unknown plans read as free, same as planLimits itself.
    const [planRow] = await db
      .select({ plan: users.plan })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const cap = (await capExempt(db, userId))
      ? null
      : planLimits(planRow?.plan ?? "free").agentRuns;
    const claim = await claimAgentRun(db, userId, cap);
    if (!claim.ok) {
      void trackPlaygroundCapHit(db, userId);
      return NextResponse.json({ error: "cap_exceeded", cap }, { status: 429 });
    }
    runsUsed = claim.used;
    // No headers when uncapped: the client raises its paywall off these, and
    // reporting a cap that does not apply would show one to the exempt.
    if (cap !== null && claim.remaining !== null) {
      quotaHeaders[RUNS_REMAINING_HEADER] = String(claim.remaining);
      quotaHeaders[RUNS_CAP_HEADER] = String(cap);
    }
    void trackPlaygroundMessage(db, userId);
  }

  /** Undo the claim, if this turn made one and produced nothing.
   *
   * An abort NEVER refunds, however early it lands: "POST a large history,
   * abort as soon as headers return" would otherwise burn real provider input
   * tokens on a loop while the cap never moved. A user who hits Stop in the
   * first instant is charged; that is the accepted trade, and the refund
   * exists for provider and infrastructure failures, not for aborts. */
  let delivered = false;
  const refundIfWasted = () => {
    if (isApprovalLeg || delivered || request.signal.aborted) return;
    refundAgentRun(db, userId).catch((err) =>
      console.error("[playground] refund failed", err)
    );
  };

  let stream: ReadableStream<UIMessageChunk>;
  // Same lifetime as `stream`: computed inside the try, consumed by the tap on
  // the response below, which is outside it.
  let pendingTitle: string | null = null;
  // SCRUM-243: set by the runtime's error hook when the token ceiling refused
  // the next model call, read by the stream wrapper when the resulting error
  // chunk goes past, so the size-kind stop notice precedes it.
  let ceilingHit = false;
  /** Hoisted out of the try below because the stream taps close over it: the
   * tool-call events are emitted while the stream drains, long after this
   * block returns. */
  let usageRunId: string | undefined;
  /* THE SOFT CEILING (SCRUM-251). The run's weighted total is read at each
   * step start, which is the total after the previous step. A skill run that
   * crosses RUN_SOFT_CEILING between two readings is reported once as a
   * `soft` ceiling hit with both readings; its next step carries the closing
   * instruction, appended by the agent's input processor off the same
   * accumulator. The hard stop reports the same two numbers: the total at
   * the last step start and the total the ceiling refused at. */
  let lastStepTotal = 0;
  let softNoticed = false;
  const weightedNow = () => (usageRunId ? runTokensUsed(usageRunId) : 0);
  const ceilingHitProps = (reason: "soft" | "hard", post: number) => ({
    reason,
    run_id: usageRunId ?? "",
    skill: skillSlug,
    pre_step_weighted: lastStepTotal,
    post_step_weighted: post,
  });
  const onStepStart = () => {
    const total = weightedNow();
    if (skillSlug && !softNoticed && lastStepTotal < RUN_SOFT_CEILING && total >= RUN_SOFT_CEILING) {
      softNoticed = true;
      void trackPlaygroundRunCeilingHit(db, userId, ceilingHitProps("soft", total));
    }
    lastStepTotal = total;
  };
  /* THE ACCOUNTING ROW (SCRUM-257). Written from the same accumulator the
   * ceiling reads, at each step start after the first (when the previous
   * step's usage is in) and once more when the run ends, with the end time
   * only on that last write. An approval leg resumes the original run, so
   * its writes land on that run's row; the start time is kept as first
   * written by the upsert. A run that produced no usage writes nothing. */
  const runStartedAt = new Date();
  const writeUsage = (endedAt: Date | null) => {
    if (!usageRunId) return;
    const usage = runUsage(usageRunId);
    if (usage.steps === 0) return;
    void recordRunUsage(
      db,
      {
        runId: usageRunId,
        userId,
        threadId: threadForTurn,
        skill: skillSlug,
        model: env.PLAYGROUND_MODEL,
        startedAt: runStartedAt,
        endedAt,
      },
      usage
    );
  };
  const summary = (): RunSummaryData | null => {
    if (!usageRunId) return null;
    const usage = runUsage(usageRunId);
    if (usage.steps === 0) return null;
    return {
      steps: usage.steps,
      weightedTokens: Math.round(usage.weighted),
      costUsd: costUsd(env.PLAYGROUND_MODEL, usage),
      model: env.PLAYGROUND_MODEL,
    };
  };
  /* THE ANSWERS THIS REQUEST TAKES. An approval answer is taken by the first
   * request that carries it: the record checks and marks it in one step, so
   * of any number of requests carrying the same answer, one acts on it. Yes
   * and no are taken alike. What this request took is decided here, once,
   * and everything below reads that one decision: the calls it approves and
   * the answers the runtime is handed.
   *
   * Only the check right after it stands between this and the block that
   * hands the request to the runtime, and that check returns with nothing
   * taken. If the block throws, the runtime was never handed the request,
   * and the answers this request took are given back there, so they count
   * the next time they are posted. Giving back touches only what this
   * request still holds.
   *
   * Once the runtime has been handed the request, this request holds what
   * it took until its response has ended, and then the answers are kept in
   * the record, whatever became of the resume. A held answer is in no
   * user's share of the record, so nothing a user answers while a response
   * is open makes room from an answer that response took. The response's
   * end is learned in one place, the `onClosed` tap of the stream below,
   * which is met however the response ends.
   *
   * An answer this request did not take is told apart by why. One on record
   * was handed on by an earlier request, and this request may mark it again
   * as the user's newest. One another request holds, or one given no take
   * for want of room, was handed on by nobody: this request leaves it
   * exactly as it found it. Room is bounded for each user and over all of
   * them, and a user at their bound takes none from anyone else.
   *
   * A PLACE IN FLIGHT COMES FIRST. A user has at most so many requests that
   * answer a card in flight at once. One more is refused here, before any
   * answer of it is taken, so nothing of it is held, counted, or handed on,
   * and the same answer can be given again. The place is given up where the
   * answers stop being this request's to hold: when it took none, when the
   * runtime was never handed it, and when its response has ended or could
   * not be made. */
  const place = isApprovalLeg ? answerRequestStarted(userId) : null;
  if (isApprovalLeg && place === null) {
    return NextResponse.json({ error: TOO_MANY_ANSWER_REQUESTS_ERROR }, { status: 429 });
  }
  const taken: ApprovalAnswer[] = [];
  /** This request's takes, by approval id. */
  const takes = new Map<string, ApprovalTake>();
  /** The answers this request carries that an earlier one handed on. */
  const handedOnBefore: ApprovalAnswer[] = [];
  /** How many answers were given no take for want of room, by which bound.
   *
   * The user's own bound is counted whether or not this route can meet it.
   * A user's requests in flight (`MAX_ANSWER_REQUESTS_IN_FLIGHT`), each
   * taking at most `MAX_NEW_APPROVAL_ANSWERS`, hold fewer answers together
   * than one user may (`MAX_ANSWERS_PER_USER`), so no request through this
   * route is refused at that bound while the three stand as they are. It is
   * the record's own rule, and it is the one that holds whatever the other
   * two become, so it is read and reported here. */
  const noRoom = { "user-full": 0, full: 0 };
  for (const answer of givenNow) {
    const outcome = takeApproval(answer.approvalId, userId);
    if (outcome.take === null) {
      if (outcome.why === "on-record") handedOnBefore.push(answer);
      else if (outcome.why !== "held") noRoom[outcome.why] += 1;
      continue;
    }
    taken.push(answer);
    takes.set(answer.approvalId, outcome.take);
  }
  /** Whether an answer the runtime would act on is one this request did not
   * take: one on the last message that another request took or that was
   * given no take, and every one on an earlier message. None of them is
   * handed to the runtime. */
  const notTaken = (approvalId: string) =>
    !takes.has(approvalId) && answers.some((answer) => answer.approvalId === approvalId);
  // A request with no answer left to take was answered above, and nothing
  // waited between that and the take. So this is met only when there was
  // no room for a take of any answer this request carries. Nothing was
  // taken, and there is nothing to give back but the place.
  //
  // No room is not an answer taken before: the answers are free, and the
  // same request can take them once a hold has ended. So it is told to try
  // again, and the line says which bound it met, in counts alone. A request
  // that took some answers and was refused room for others is not met here:
  // it goes on with what it took.
  if (isApprovalLeg && taken.length === 0) {
    place?.();
    if (noRoom["user-full"] + noRoom.full === 0) return alreadyAnswered();
    console.warn(
      `[playground] no room to take an approval answer: ${noRoom["user-full"]} of ${givenNow.length} refused at the user's bound, ${noRoom.full} at the bound over every user`
    );
    return NextResponse.json({ error: APPROVAL_ROOM_FULL_ERROR }, { status: 429 });
  }
  try {
    // The person's decision is reported by a request that took an answer, and
    // by no other: one answered above reports nothing. It says what the
    // request took: one event for the cards it approves and one for the
    // cards it declines, each with its own count. An answer the request
    // carries and did not take is counted by the request that takes it.
    // Sent from inside this block, so nothing but the check above stands
    // between the take and the block. The report is not waited for and its
    // failure is its own: it cannot end this block. Anything that does end
    // it before the runtime is handed the request gives the answers back
    // below, as it must.
    const approvedCount = taken.filter((answer) => answer.approved).length;
    const declinedCount = taken.length - approvedCount;
    if (approvedCount > 0) void trackPlaygroundConfirm(db, userId, "approved", approvedCount);
    if (declinedCount > 0) void trackPlaygroundConfirm(db, userId, "denied", declinedCount);
    // Per-request identity, and identity only (SCRUM-188): the agent is an
    // in-process client of our own MCP, which resolves tokens, accounts and
    // scope gates per call itself. The agent layer no longer loads or
    // threads any credential.
    //
    // The context is built holding every policy key at the value that means
    // "not" (not a skill run, nobody watching, no call approved, no call
    // declined). What follows sets this request's own over those, so the
    // tools take their policy from this request alone.
    const requestContext = buildPluginRequestContext({ userId });

    // The run this turn belongs to, so each model call can report its tokens
    // against it. On an approval leg the runtime resumes the ORIGINAL run, so
    // the id comes off the approval that was just verified rather than being
    // minted again — otherwise a run that paused for approval would report as
    // two runs and halve its own token total.
    // The run is the one the first answer this request took names. An
    // answered card can sit earlier in the conversation and name an older
    // run, which this request does not resume. An answer leg has taken an
    // answer by here: one that took none was answered above.
    usageRunId = isApprovalLeg ? (resumed?.runId ?? taken[0]?.runId) : mintRunId(userId);
    if (usageRunId) requestContext.set(RUN_ID_CONTEXT_KEY, usageRunId);
    // Told to the client so its Stop can name this run (SCRUM-258).
    if (usageRunId) quotaHeaders[RUN_ID_HEADER] = usageRunId;
    // A skill run has its own approval policy (see skill-run-gate.ts); the
    // tool resolver reads this key and swaps the policy for this one request.
    if (skillSlug) {
      requestContext.set(SKILL_RUN_CONTEXT_KEY, skillSlug);
      // A person started this run from the dashboard and is watching it. Only
      // this route says so; a run nobody is watching never carries the key.
      requestContext.set(SKILL_RUN_ATTENDED_KEY, true);
    }
    // The calls the user approved in this request, for every leg that answers
    // a card, a skill run's included. The tools run a call that asks for
    // approval only when its id is here, so this is built from the answers
    // that passed the ownership gate above and that this request took, and
    // from nothing else in the body. A turn that answers nothing keeps the
    // empty set it was built with, and approves none.
    if (isApprovalLeg) requestContext.set(APPROVED_CALLS_KEY, approvedCallsIn(taken));
    // Beside them, the run each was approved under: the tools keep a record
    // of the calls they have dispatched, by run and call, and dispatch each
    // at most once.
    if (isApprovalLeg) requestContext.set(APPROVED_CALL_RUNS_KEY, approvedCallRunsIn(taken));
    // And the calls the user said no to. The tools never run one of those,
    // whatever a tool's own approval question answers when the run resumes.
    if (isApprovalLeg) requestContext.set(DECLINED_CALLS_KEY, declinedCallsIn(answers));
    // Whether this leg may take a step a skill run never takes. Never on a
    // skill run's leg. On a fresh turn of an ordinary conversation, yes: the
    // step asks, as every write does there. On an answer leg, only when this
    // process's own record says every run the answers name is an ordinary
    // one. Every posted answer the runtime would act on is read for this,
    // an earlier message's as much as the ones this request took. A run
    // with no record may be a skill run whose earlier steps showed no card,
    // so it is held, as a skill run's would be.
    requestContext.set(
      NEVER_STEPS_ALLOWED_KEY,
      !skillSlug && (!isApprovalLeg || answers.every((answer) => kindOfRun(threadForTurn, answer.runId) === "ordinary"))
    );

    // One event per RUN, not per leg. An approval leg resumes a run that was
    // already counted and already claimed, so emitting here would report two
    // runs for one turn and overstate exactly the number the allowance is
    // measured in.
    if (!isApprovalLeg && usageRunId) {
      void trackAgentRun(db, userId, {
        runId: usageRunId,
        runsUsed,
        skill: skillSlug,
        ...(skillTrigger ? { trigger: skillTrigger } : {}),
        // SCRUM-96: the first run of a thread opened by the connect landing.
        // Attribution only, a boolean; it changes nothing about the run.
        ...(body?.afterConnectLanding === true ? { afterConnectLanding: true } : {}),
      });
    }

    // NAME THE CONVERSATION, ONCE, FROM WHAT THE USER ALREADY TYPED.
    //
    // Computed here, WRITTEN WHEN THE STREAM CLOSES. On a brand new
    // conversation the thread row does not exist until the runtime has written
    // it, so titling before the turn finds nothing to title, the ownership
    // check correctly refuses, and a single-turn conversation would sit on the
    // date fallback forever. Deferring to the close is what makes the first
    // turn the one that names it.
    //
    // Fire and forget, never awaited: a label on a list must not be able to
    // delay or fail a turn. `setThreadTitleIfEmpty` is a no-op once a title
    // exists, so re-running it on later turns costs a read and changes nothing.
    pendingTitle = threadTitle(firstUserMessageText(messages));

    stream = (await handleChatStream({
      mastra: getMastra(),
      agentId: DATATORAG_AGENT_ID,
      version: MASTRA_STREAM_VERSION,
      // Reasoning parts reach the client (SCRUM-262): the thinking row opens
      // them from a caret. The runtime drops them unless asked. What the
      // route stores about a run stays behaviour only: nothing below reads a
      // reasoning delta into the usage table or an analytics event. The
      // keepalive still covers the gap before the first chunk.
      sendReasoning: true,
      params: {
        // The runtime is handed the answers this request took, and no
        // other. An answer an earlier request already handed on approves
        // nothing, and the runtime would wait on it before acting on the
        // new one. An answer on an earlier message is not one this request
        // gives, and is not handed on.
        messages: withoutHandedOnAnswers(runMessages, trigger, notTaken) as never,
        trigger,
        // `requestContext` belongs in `params`, not in `defaultOptions`. The
        // handler spreads these options into the resume leg it starts when it
        // finds an approval, which is what carries the caller's identity —
        // and therefore their plugin tokens — across the suspend. Put it
        // anywhere else and the resumed write runs with no credentials.
        requestContext,
        // Threads are namespaced by user, so a client-supplied conversation id
        // can only ever address that user's own threads: the same id sent by
        // two users derives two different threads. Ownership by construction
        // again, for the same reason as the run id — and here it costs
        // nothing, since the derivation is stable across restarts.
        memory: {
          thread: threadForTurn,
          resource: userId,
        },
        // A fresh turn gets a run id minted for THIS user; that id is what
        // ends up inside the approval id the client sends back, and what the
        // gate above verifies. On an approval leg the runtime takes the run id
        // from the approval itself, so supplying one here would be ignored.
        ...(isApprovalLeg ? {} : { runId: usageRunId as string }),
        // The step budget is ours (SCRUM-234): the runtime's default of five
        // ended a real skill run silently after its fifth model call.
        maxSteps: skillSlug ? SKILL_RUN_MAX_STEPS : CHAT_MAX_STEPS,
        // Ends a run whose model call never answers. The keepalive below holds
        // the response open, so nothing else would. The runtime reports it as
        // an `abort` chunk, which `instrumentStream` turns into a failure.
        abortSignal: AbortSignal.timeout(skillSlug ? SKILL_RUN_TIMEOUT_MS : CHAT_RUN_TIMEOUT_MS),
        // A skill run thinks at a bounded effort per step (SCRUM-248); an
        // ordinary turn carries no thinking setting and keeps the default.
        ...(skillRun ? { providerOptions: skillRunProviderOptions(skillRun) } : {}),
      },
      onError: (err) => {
        // The token ceiling is a PRODUCT STATE, not a failure: say what
        // happened in the user's terms instead of the generic error line.
        if (isRunTokenCeilingError(err)) {
          ceilingHit = true;
          void trackPlaygroundRunCeilingHit(db, userId, ceilingHitProps("hard", weightedNow()));
          return RUN_CEILING_MESSAGE;
        }
        return logAndGenericError("[playground] stream error", err);
      },
    })) as ReadableStream<UIMessageChunk>;
  } catch (err) {
    // Failed before a single chunk existed — refund, since the claim landed
    // but no work happened.
    refundIfWasted();
    // The runtime was never handed this request, so the answers it took are
    // given back: they count the next time they are posted. Its place in
    // flight is given up with them.
    for (const take of takes.values()) take.giveBack();
    place?.();
    return NextResponse.json(
      { error: logAndGenericError("[playground] turn failed", err) },
      { status: 500 }
    );
  }

  // SCRUM-254: the run's record for this thread, written from the stream
  // events below and read by the thread route when a viewer comes back. An
  // approval leg resumes the run already on record.
  const stepCap = skillSlug ? SKILL_RUN_MAX_STEPS : CHAT_MAX_STEPS;
  if (!isApprovalLeg && usageRunId) {
    runStarted(threadForTurn, { runId: usageRunId, skill: skillSlug, cap: stepCap });
  }
  // The runtime took this request and handed back a stream. That is all that
  // is known here: each run is resumed as the stream is read, and a resume
  // can still fail. An answer counts once from this point all the same. An
  // answered card can stay on the user's page and come back with every later
  // answer, and it must not approve anything then; if its resume failed, the
  // user asks again and answers a new card. Only an answer that names a call
  // is kept: no other can approve one. Each is kept in the user's own share
  // of the record, so no user's answers take another user's place. Yes and
  // no are both kept, and one carried again is kept again as the user's
  // newest: the record is also what tells the next request which answers
  // were handed on before, and a request carries no more answers than a
  // share holds, so the record knows every answer of the step being
  // answered that the page still carries. Of the answers on the last
  // message this request did not take, only one the record already held is
  // marked again, here. One another request holds is that request's to keep
  // or give back, and one given no take for want of room was handed on by
  // nobody. An answer on an earlier message is not marked at all: no
  // request takes it, so the record has nothing to say of it.
  for (const answer of handedOnBefore) approvalAnswered(answer.approvalId, userId);
  /** Puts the answers this request took in the record. Called when this
   * request's response has ended: until then the request holds them. */
  const keepTaken = () => {
    for (const take of takes.values()) take.keep();
  };

  // The keepalive wraps OUTSIDE the instrumented stream, so a keepalive never
  // reaches the refund gate as delivered content (SCRUM-254).
  const respond = () => createUIMessageStreamResponse({
    headers: quotaHeaders,
    stream: withKeepalive(sayingDeclined(instrumentStream(
      stream,
      {
      onDelivered: () => { delivered = true; },
      // NO TOOL METERING HERE, DELIBERATELY. It used to live on this tap, and
      // the vantage point was the problem: a stream chunk knows a tool's name
      // and nothing else, so every agent row reached `usage_events` with a null
      // connector and a zero latency. Metering now wraps the tool's `execute`
      // in `mastra/mcp/client.ts`, where the connector, the account and the
      // real duration are all in scope. Putting it back here would double-count
      // every call.
      onApprovalShown: () => { void trackPlaygroundConfirm(db, userId, "shown", 1); },
      ceilingStopped: () => ceilingHit,
      onFailure: (err) => {
        // A ceiling stop is not a wasted turn: the run really consumed its
        // budget, so the claim stands and no refund applies. Everything the
        // run finished before the stop was already streamed.
        if (isRunTokenCeilingError(err)) {
          void trackPlaygroundRunCeilingHit(db, userId, ceilingHitProps("hard", weightedNow()));
          return RUN_CEILING_MESSAGE;
        }
        refundIfWasted();
        return logAndGenericError("[playground] turn failed", err);
      },
      onStep: () => {
        runStep(threadForTurn);
        onStepStart();
        writeUsage(null);
      },
      onEnd: (how, at) => {
        runEnded(threadForTurn, how);
        writeUsage(new Date());
        // SCRUM-255: one event says how the run ended. The reason names the
        // ending; the viewer leaving is a separate fact, since a dropped
        // connection does not end a run.
        const reason =
          how.state === "stopped"
            ? how.limit === "user"
              ? "stopped_by_user"
              : how.limit === "size"
                ? "hard_ceiling"
                : "step_budget"
            : how.state === "failed"
              ? "failed"
              : softNoticed
                ? "soft_ceiling"
                : "completed";
        void trackPlaygroundRunEnded(db, userId, {
          reason,
          run_id: usageRunId ?? "",
          skill: skillSlug,
          viewer_left: at.viewerLeft,
          steps: at.steps,
          pre_step_weighted: lastStepTotal,
          post_step_weighted: weightedNow(),
          thinking_tokens: usageRunId ? runReasoningTokensUsed(usageRunId) : 0,
        });
      },
      summary,
      // The response has ended: the runtime's stream is done, or it threw,
      // or something thrown while it was read ended the response, or the
      // caller left and the rest of it was read to its end. This is the one
      // place that is learned, and every ending reaches it. The answers go
      // on record, and the place in flight is free again.
      onClosed: () => {
        keepTaken();
        place?.();
        // The thread row exists by now, which is the whole reason the title
        // waits.
        if (!pendingTitle) return;
        void setThreadTitleIfEmpty(userId, threadForTurn, pendingTitle).catch(
          () => {
            // A missing title is cosmetic and the list falls back to the
            // thread's date. Not worth surfacing to the user.
          }
        );
      },
      },
      { skill: skillSlug, stepCap }
    ), declinedOnLastMessage(messages, trigger))),
  });
  // The runtime has the request from here, so nothing below gives an answer
  // back. If the response cannot be made, there is no stream whose end would
  // be learned, and the request ends here instead: what it took goes on
  // record, as it would at the response's end, and its place in flight is
  // free. Both are safe to do twice, so a response that was partly made and
  // ends later changes nothing.
  try {
    return respond();
  } catch (err) {
    keepTaken();
    place?.();
    throw err;
  }
});
