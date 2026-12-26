import { createHash, createHmac, randomBytes } from "node:crypto";
import { safeStringEqual } from "@datatorag-mcp/auth";

/**
 * Who is allowed to approve a suspended tool call.
 *
 * WHY THIS FILE EXISTS — the agent runtime does not answer that question.
 * Resuming a suspended run is a lookup by run id and nothing else: the id is
 * the only credential. Nothing compares the resuming caller against the
 * identity the run was created under, so a caller who presents someone else's
 * run id gets someone else's run. This was not inferred from the types — it
 * was reproduced end to end against a real MCP server, and the victim's write
 * really executed on it, which is the only evidence that counts. That
 * reproduction is kept, next to the proof that the route's gate defeats it, in
 * `../../app/api/playground/chat/route.ownership.test.ts`.
 *
 * It is worse than "an endpoint we must remember to check", because the run id
 * is not something we hand out deliberately: it is embedded in the approval id
 * that goes to the browser as part of the ordinary chat stream, and it comes
 * back inside a client-supplied messages array. There is no separate resume
 * endpoint to guard.
 *
 * SO OWNERSHIP IS BUILT INTO THE ID. A run id minted here is a nonce plus an
 * HMAC over (that nonce, the owning user). Verification recomputes the tag
 * with the id of the user who is asking: only the owner reproduces it. Nobody
 * can construct a valid id for a user they are not, and — unlike a
 * secrecy-based scheme — an id that leaks (a log line, a screen share, a
 * shared browser profile) still cannot be redeemed by anyone else.
 *
 * The consequence worth stating plainly: an approval whose run id does not
 * verify is not resumable BY ANY PATH, because a run that was never minted
 * here can never have been suspended here either.
 *
 * KEY LIFETIME. The key is random per process and never persisted, and that is
 * deliberate rather than an oversight. It does mean a restart invalidates every
 * outstanding approval id: the run snapshot itself lives in Postgres and
 * survives, but no id minted by the old process verifies against the new key,
 * so a user who was mid-approval re-runs the prompt. That was already the
 * outcome — and the same message — before, so nothing regressed, and it buys
 * not having a long-lived secret to store and rotate. Production runs a single
 * gateway container, so it costs one re-run per deploy at worst.
 *
 * If the gateway ever runs more than one process, this key must move to shared
 * configuration — otherwise an approval would only verify on the instance that
 * happened to serve the turn that minted it. Until then a shared secret would
 * be a liability with no benefit.
 *
 * The same holds for the record of answers handed on and for the answers a
 * request holds (`run-registry.ts`). Both are this process's memory, and an
 * answer counts once because one process reads and writes them. With more
 * than one process they would have to be shared, as the key would.
 */
const KEY = randomBytes(32);

/** Separator between the nonce and its tag.
 *
 * Must not be `::`, and must not contain it: the framework recovers the run id
 * from an approval id by splitting on the LAST `::`, so a run id containing
 * that sequence would be torn apart at the wrong place and would never verify.
 * `~` is outside the base64url alphabet used for both halves, so the split
 * below is unambiguous. */
const SEPARATOR = "~";

function tag(userId: string, nonce: string): string {
  // NUL-separated so a userId ending in the nonce's first characters cannot
  // collide with a different (userId, nonce) pair that concatenates the same.
  return createHmac("sha256", KEY).update(`${userId}\u0000${nonce}`).digest("base64url");
}

/** A fresh run id owned by `userId`.
 *
 * Handed to the agent when a turn starts, which is what puts it in front of
 * the approval id the client later sends back. */
export function mintRunId(userId: string): string {
  const nonce = randomBytes(16).toString("base64url");
  return `${nonce}${SEPARATOR}${tag(userId, nonce)}`;
}

/** Whether `runId` was minted for `userId` by this process.
 *
 * False for anything not minted here at all — a made-up id, an id from a
 * previous process, or a well-formed id belonging to somebody else. The
 * comparison is constant-time so a caller cannot search for a valid tag by
 * timing the response. */
export function ownsRunId(userId: string, runId: string): boolean {
  const at = runId.indexOf(SEPARATOR);
  if (at === -1) return false;
  // The shared comparator, same as the OAuth paths: it hashes both sides to a
  // fixed length first, so it never throws on a mismatched length and needs no
  // length pre-check of its own.
  return safeStringEqual(runId.slice(at + SEPARATOR.length), tag(userId, runId.slice(0, at)));
}

/** One approval decision found in a client-supplied messages array. */
export type ApprovalTarget = { runId: string; approved: boolean };

/** Every approval response anywhere in a request, whether or not the runtime
 * would act on it.
 *
 * Deliberately a SUPERSET of what the runtime extracts. The runtime's own
 * extractor is not exported, so matching it exactly is not something we could
 * verify or keep in lockstep — but we do not need to match it, we need to
 * dominate it. It ignores approvals we would see (it looks only at requests
 * whose final message is an assistant one, and drops parts whose tool-call id
 * disagrees with the approval id); it can never act on one we would MISS. So
 * checking everything found here is sufficient however that extractor changes,
 * and the failure mode of a future divergence is a rejected request rather
 * than an unchecked resume.
 *
 * The run id is recovered by splitting the approval id at its LAST `::`, the
 * join the runtime uses. Ids from {@link mintRunId} never contain that
 * sequence, so the split is exact for anything we issued — and anything we did
 * not issue fails {@link ownsRunId} regardless of where it splits.
 *
 * Written against `unknown` on purpose: this reads a request body, so every
 * level of it is hostile until proven otherwise. */
export function findApprovalTargets(messages: unknown): ApprovalTarget[] {
  return findApprovalAnswers(messages).map(({ runId, approved }) => ({ runId, approved }));
}

/**
 * The longest approval id the chat route accepts.
 *
 * An approval id is a run id, the separator, and the tool call's id. A run
 * id minted here is always 66 characters (see {@link mintRunId}: a 22
 * character nonce, the separator, a 43 character tag), and a provider's
 * tool call id is a few dozen, so a real id is around a hundred. Anything
 * longer was not issued here. The route refuses it exactly as it refuses an
 * approval for a run that is not the user's, before it is used for anything.
 */
export const MAX_APPROVAL_ID_LENGTH = 256;

/**
 * The most approval answers one chat request may carry, yes and no alike,
 * counted over the whole posted conversation as {@link findApprovalAnswers}
 * finds them.
 *
 * WHAT A PAGE'S REQUEST CARRIES. A step can hold several calls that each
 * need the person's yes. The runtime asks about them one after another, and
 * the page posts each answer when it is given. What stays an answer on the
 * page after that depends on what was said:
 *
 * - A card answered yes stays an answer until its step is over, which is
 *   when the runtime sends the call's result. So each request of a step
 *   carries the step's earlier yes answers again, beside the new one.
 * - A card answered no is said back to the page as declined, on the response
 *   to the request that carried it ({@link declinedOnLastMessage}), and is
 *   not carried again.
 *
 * Once a step is over none of its cards is an answer, and a conversation
 * opened again holds none. So a request carries the yes answers of the one
 * step being answered, the answer just given, and any left by a request
 * whose response never arrived. `route.gated-step.test.ts` holds this
 * against the real runtime and the page's own rule.
 *
 * WHAT THE NUMBER MEANS. Sixty-four is the most calls of one step a person
 * can approve, a card at a time. The number of steps does not enter: twelve
 * for a chat run (`CHAT_MAX_STEPS`), sixty for a skill run
 * (`SKILL_RUN_MAX_STEPS`), and each step starts from none. Nothing fixes how
 * many calls one step makes, so a step that asked for more would be refused
 * at its sixty-fifth yes. That is past what a person answers one card at a
 * time.
 *
 * WHY EVERY ANSWER IS COUNTED, and not only the ones given for the first
 * time. Which answers were handed on before is read from the record in
 * `run-registry.ts`, and that record gives each user sixty-four places. It
 * has to hold every answer of the step being answered that a page still
 * carries, or it could not tell the route which ones to leave out of what
 * the runtime is handed ({@link withoutHandedOnAnswers}). So a request may
 * carry no more than a user's share holds. The one count also bounds what a request can approve,
 * what the runtime can be handed, and what the route reads, and it is taken
 * before the record is read at all.
 *
 * The count is taken of a request that answers a card: one the runtime
 * would act on an answer of. A new message from the person answers nothing,
 * whatever answered cards its history still carries, so it is not counted
 * and a conversation holding many of them stays open to the person. A
 * request over the count is refused before any answer in it is used for
 * anything. The refusal names the count, which the sender already knows,
 * and nothing about whose the answers are, since none has been checked.
 */
export const MAX_APPROVAL_ANSWERS = 64;

/**
 * The most answers a request gives ({@link answersGivenNow}: the ones on its
 * last message) that the record has not seen: ones no request has taken, on
 * record or held. An answer on an earlier message is not counted, because
 * it is not taken.
 *
 * The runtime asks about one card at a time and the page posts each answer
 * when it is given, so a request from the page gives one answer the record
 * has not seen. Its last message holds more only when the record no longer
 * holds answers of the step being answered that the page still carries.
 * Eight leaves room for several of those.
 *
 * A request over it is refused whole, as one over
 * {@link MAX_APPROVAL_ANSWERS} is and with the same words, before any answer
 * of it is taken. It is decided after the answers have passed the ownership
 * check: the record is read only for answers that are the user's own.
 */
export const MAX_NEW_APPROVAL_ANSWERS = 8;

/** One approval decision with the whole of what it names: the approval id as
 * the browser sent it, and the tool call it answers. `toolCallId` is the id's
 * own tail when the runtime would act on the answer: it sits on a tool
 * call's own part, and that part names the same call. It is null for any
 * other, which the runtime never acts on. */
export type ApprovalAnswer = ApprovalTarget & { approvalId: string; toolCallId: string | null };

/** Whether a message part is a tool call's own part, as the runtime tells
 * one: by its type. */
function isToolCallPart(part: unknown): boolean {
  const type = (part as { type?: unknown } | null)?.type;
  return typeof type === "string" && (type.startsWith("tool-") || type === "dynamic-tool");
}

/** The same decisions {@link findApprovalTargets} finds, from the same walk,
 * with the id and the call each one names. */
export function findApprovalAnswers(messages: unknown): ApprovalAnswer[] {
  if (!Array.isArray(messages)) return [];
  const targets: ApprovalAnswer[] = [];
  for (const message of messages) {
    const parts = (message as { parts?: unknown })?.parts;
    if ((message as { role?: unknown })?.role !== "assistant" || !Array.isArray(parts)) continue;
    for (const part of parts) {
      if ((part as { state?: unknown })?.state !== "approval-responded") continue;
      const approval = (part as { approval?: unknown })?.approval as
        | { id?: unknown; approved?: unknown }
        | undefined;
      if (typeof approval?.id !== "string") continue;
      const at = approval.id.lastIndexOf("::");
      // `<= 0` rather than `=== -1`: an id that STARTS with the separator has
      // an empty run id, which is not something we ever minted.
      if (at <= 0) continue;
      const named = approval.id.slice(at + "::".length);
      targets.push({
        runId: approval.id.slice(0, at),
        approved: approval.approved === true,
        approvalId: approval.id,
        toolCallId:
          isToolCallPart(part) && named !== "" && (part as { toolCallId?: unknown }).toolCallId === named ? named : null,
      });
    }
  }
  return targets;
}

/**
 * The answers in a request that the runtime will act on: the ones it tries
 * to resume a waiting call for. Empty for every other request.
 *
 * This is the chat route's one definition of an answer leg, and it is the
 * runtime's own: the runtime resumes, where it would otherwise start a run,
 * only for a request that ends on an assistant message, is not a
 * regenerate, and carries at least one answer it acts on. A request that is
 * an answer leg claims no run, because the run it resumes was counted when
 * it started, and every other request that makes the model run is counted
 * as a fresh turn. So the two readings must be one: what this calls an
 * answer leg is what the runtime resumes, and nothing else.
 * `run-ownership.test.ts` holds this equal to the runtime, run on the same
 * requests.
 *
 * The ownership gate does not use this. It reads every answer in the
 * request, acted on or not, with {@link findApprovalAnswers}.
 *
 * This is what the runtime would do with the request as it was posted. The
 * route hands it fewer answers than these: only the ones on the last
 * message ({@link answersGivenNow}), and of those only the ones the request
 * took. The same test holds that reading equal to the runtime's too, run on
 * the messages as the route hands them.
 */
export function answersToResume(messages: unknown, trigger: string): ApprovalAnswer[] {
  if (!Array.isArray(messages) || trigger === "regenerate-message") return [];
  if ((messages[messages.length - 1] as { role?: unknown } | null | undefined)?.role !== "assistant") return [];
  return findApprovalAnswers(messages).filter((answer) => answer.toolCallId !== null);
}

/**
 * The answers a request gives: of the answers the runtime would act on
 * ({@link answersToResume}), the ones on the request's last message. Empty
 * for a request that is not an answer leg.
 *
 * A REQUEST ANSWERS THE CARDS OF ITS LAST MESSAGE. The page posts an answer
 * when the last message is the agent's and holds an answer given on that
 * page (`approval-answers.ts`), so an answer being given is on the last
 * message. An answered card on an earlier message is a leftover: its post
 * never arrived, or its request was refused or failed, and the person has
 * sent a new message since. That message ended the matter. The run the
 * leftover names is one the person has moved past, and a later answer to
 * another card is no word about it.
 *
 * So these are the only answers the chat route takes, approves a call from,
 * and hands the runtime. An answer on an earlier message is not taken, is
 * not counted among the answers the record has not seen, approves nothing,
 * and is taken out of what the runtime is handed
 * ({@link withoutHandedOnAnswers}), so the runtime neither resumes its call
 * nor looks for it. To have that call run, the person asks for the action
 * again and answers the new card.
 *
 * Every other reading of a request stays on all of its answers: whose they
 * are, how many it carries, whether it is an answer leg at all, which run's
 * policy the leg takes, and which calls it declines.
 */
export function answersGivenNow(messages: unknown, trigger: string): ApprovalAnswer[] {
  if (!Array.isArray(messages) || answersToResume(messages, trigger).length === 0) return [];
  return findApprovalAnswers([messages[messages.length - 1]]).filter((answer) => answer.toolCallId !== null);
}

/**
 * An answer leg's messages as the runtime should be handed them: the
 * request's own, with each answer this request does not hand on put back to
 * a call that has no answer. `handedOn` says which those are, by approval
 * id. The chat route names two kinds: an answer an earlier request already
 * handed on, and an answer that is not on the last message
 * ({@link answersGivenNow}), which no request hands on.
 *
 * The runtime reads the answers on every message of a request, so an
 * answer that is not handed on is put back as a call with no answer, which
 * the runtime does not read.
 *
 * The runtime asks about a step's gated calls one after another, and sends
 * no result for the first until the step is over. So the first card stays
 * answered on the page, and its answer comes back with the answer to the
 * second. The runtime would try it again, find its call no longer waiting,
 * and wait for it to appear before moving on to the answer that is new. It
 * approves nothing either way, since an answer counts once
 * (`approvalAnswered` in the run registry); handing it on again only costs
 * the person that wait, once for each such answer.
 *
 * The messages come back as they were when there is nothing to take out,
 * and also when every answer would be taken out: something must be left
 * for the runtime to act on, or it would read the request as a new turn
 * rather than as an answer. The chat route answers such a request itself
 * and hands the runtime nothing. Nothing is added and no answer is changed,
 * so what the runtime acts on is never more than the request carried.
 */
export function withoutHandedOnAnswers(
  messages: unknown[],
  trigger: string,
  handedOn: (approvalId: string) => boolean
): unknown[] {
  const answers = answersToResume(messages, trigger);
  const again = answers.filter((answer) => handedOn(answer.approvalId)).length;
  if (again === 0 || again === answers.length) return messages;
  return messages.map((message) => {
    const parts = (message as { parts?: unknown })?.parts;
    if ((message as { role?: unknown })?.role !== "assistant" || !Array.isArray(parts)) return message;
    return {
      ...(message as object),
      parts: parts.map((part) => {
        const id = ((part as { approval?: { id?: unknown } } | null)?.approval ?? {}).id;
        const answered = (part as { state?: unknown } | null)?.state === "approval-responded";
        return answered && typeof id === "string" && handedOn(id) ? { ...(part as object), state: "input-available" } : part;
      }),
    };
  });
}

/**
 * The calls the person declined on the last message of an answer leg, by
 * call id.
 *
 * The runtime tells the page nothing about a declined call: no result and
 * no word that it was declined. The page would keep the card as answered,
 * post that answer again with every later one, and post the call to the
 * next turn with no result, where the model is then given a history that
 * leaves the call out. So the route says it, with the chunk the page's chat
 * runtime already understands, for the calls this names. Only the last
 * message's: that is the message the page applies a chunk to.
 */
export function declinedOnLastMessage(messages: unknown[], trigger: string): string[] {
  if (answersToResume(messages, trigger).length === 0) return [];
  const declined: string[] = [];
  for (const answer of findApprovalAnswers([messages[messages.length - 1]])) {
    if (!answer.approved && answer.toolCallId !== null && !declined.includes(answer.toolCallId)) declined.push(answer.toolCallId);
  }
  return declined;
}

/** The conversation thread a client-supplied chat id maps to, for this user.
 *
 * Conversation ids are chosen by the browser, so on their own they are an
 * invitation to read someone else's chat by guessing one. Folding the user id
 * into the derivation removes the question entirely: the same chat id sent by
 * two different users produces two different threads, so a thread is
 * unreachable from any account but its owner's.
 *
 * NOT keyed with {@link KEY}, and that is the point. This value has to be
 * STABLE — a thread the user comes back to tomorrow must resolve to the same
 * id, or conversation history silently forks on every restart. It does not
 * need to be unguessable, because guessing it buys nothing: the derivation
 * already binds it to one account, and thread reads are additionally scoped by
 * the `resource` we pass alongside it. Plain hashing is the right tool.
 *
 * THIS DERIVATION IS THE CONTROL, not a tidiness measure — measured, not
 * assumed. Handing the runtime one user's thread id alongside another user's
 * resource id recalls NOTHING of the first user's conversation, so reads are
 * genuinely scoped by the pair. But the write is not refused: the second
 * user's messages land in the named thread, tagged with their own resource id,
 * where neither party will ever recall them. So the reason no user can address
 * another's thread is that the id is derived here, from the session user, and
 * never accepted from the request — keep it that way. Taking a thread id off
 * the wire would not leak a conversation, but it would let anyone scribble
 * into anyone's. */
export function deriveThreadId(userId: string, clientThreadId: string): string {
  return createHash("sha256")
    .update(`${userId}\u0000${clientThreadId}`)
    .digest("base64url")
    .slice(0, 32);
}
