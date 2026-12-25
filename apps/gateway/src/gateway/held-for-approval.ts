/**
 * The answer a skill run gets for a call it may not make on its own: one that
 * would reach someone other than the user (`skillRunNeedsPerson` in
 * `mastra/mcp/skill-run-gate.ts`), or one a skill run never makes
 * (`skillRunNeverRuns` there). The agent's tool wrapper answers with it
 * instead of calling the tool, so nothing is sent and nothing changes. A
 * leg that is not a skill run's gets its own answer when it is held from the
 * second kind of call (`unmatchedApprovalResult`).
 *
 * It is a failed tool call in the shape every other one has: one text block
 * and the error flag. The sentence is fixed and carries nothing of the call.
 * What the gateway reads afterwards is the mark below, never the words: a
 * plugin or a vendor can write any sentence.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { neverInSkillRun } from "./outward-targets";

/** What the model is told. A draft, kept in this one place. */
export const HELD_FOR_APPROVAL_MESSAGE =
  "Not sent. This would reach someone other than you, and a skill run does not do that on its own. Nothing was sent or changed. Do not retry it or send it another way; tell the user what was held back and that they can do it from an ordinary conversation.";

/** Why a step a skill run never takes is held: the one reason, in the
 * sentence the model is told and in the note a run's row keeps. */
const NEVER_REASON = "A skill run does not take this step.";

/**
 * What the model is told for a call a skill run never makes (a tool the
 * table classes `never`, `neverInSkillRun`). Such a call reaches nobody, so
 * the sentence above would name a cause that is not its own. This one says
 * the real one and promises nothing: no card is shown for such a call. A
 * draft, like the sentence above.
 */
export const NEVER_IN_SKILL_RUN_MESSAGE = `Not done. ${NEVER_REASON} Nothing was sent or changed. Do not retry it or do it another way; tell the user what was held back and that they can do it from an ordinary conversation.`;

/**
 * What the model is told when the same step is held on a leg that is not a
 * skill run's: an answer leg that nothing on record says resumes an ordinary
 * conversation. The person may have approved the card in one, so neither
 * sentence above is true of them: this is not a skill run, and an ordinary
 * conversation is where they are. Every such step is a delete, so it says
 * nothing was deleted, and that asking again brings a new card. A draft,
 * like the sentences above.
 */
export const APPROVAL_NOT_MATCHED_MESSAGE =
  "Not done, and nothing was deleted. This approval could not be matched to the conversation it was given in. Do not try another way; tell the user that nothing was deleted and that they can ask again and approve the new card.";

/** The sentence a skill run's held call of this tool is answered with. */
export function heldBackMessageFor(toolName: string, args?: unknown): string {
  return neverInSkillRun(toolName, args) ? NEVER_IN_SKILL_RUN_MESSAGE : HELD_FOR_APPROVAL_MESSAGE;
}

/**
 * Whether a text holds one of the held-back sentences. The one place that
 * knows there are three. The gateway itself reads the mark below and never
 * the words; this is for whatever shows or checks the words.
 */
export function saysHeldBack(text: string): boolean {
  return (
    text.includes(HELD_FOR_APPROVAL_MESSAGE) ||
    text.includes(NEVER_IN_SKILL_RUN_MESSAGE) ||
    text.includes(APPROVAL_NOT_MATCHED_MESSAGE)
  );
}

/**
 * The gateway's own mark that a call was held, as
 * `_meta[HELD_FOR_APPROVAL_META_KEY]` = `true`. Only the tool wrapper writes
 * it, on its own refusal, and in a skill run it takes the key out of every
 * answer that came from a tool (`withoutHeldForApprovalMark`), so no plugin
 * or vendor can set it.
 */
export const HELD_FOR_APPROVAL_META_KEY = "datatorag.com/held-for-approval";

type ToolResultLike = { _meta?: Record<string, unknown>; [key: string]: unknown };

/** The refusal: the fixed sentence, the error flag, and the mark. The
 * sentence is the held tool's own (`heldBackMessageFor`); with no tool
 * named it is the one for a call that would reach someone else. The mark is
 * the same for both. */
export function heldForApprovalResult(toolName?: string, args?: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: toolName === undefined ? HELD_FOR_APPROVAL_MESSAGE : heldBackMessageFor(toolName, args) }],
    isError: true,
    _meta: { [HELD_FOR_APPROVAL_META_KEY]: true },
  };
}

/** The refusal on a leg that is not a skill run's and that nothing vouches
 * for: its own sentence (`APPROVAL_NOT_MATCHED_MESSAGE`), the error flag,
 * and the same mark. It is given nothing of the call. */
export function unmatchedApprovalResult(): CallToolResult {
  return {
    content: [{ type: "text", text: APPROVAL_NOT_MATCHED_MESSAGE }],
    isError: true,
    _meta: { [HELD_FOR_APPROVAL_META_KEY]: true },
  };
}

/** Whether a tool result carries the mark. An own key holding `true` only:
 * an inherited key, or any other value, is not one the gateway wrote. */
export function isHeldForApproval(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const meta = (result as ToolResultLike)._meta;
  if (!meta || typeof meta !== "object" || !Object.hasOwn(meta, HELD_FOR_APPROVAL_META_KEY)) return false;
  return (meta as Record<string, unknown>)[HELD_FOR_APPROVAL_META_KEY] === true;
}

/** The result with any mark removed and every other `_meta` key kept: for a
 * result the gateway did not write. A result with no mark is handed back as
 * it is. */
export function withoutHeldForApprovalMark<T>(result: T): T {
  const meta = (result as ToolResultLike | null)?._meta;
  if (!meta || typeof meta !== "object" || !Object.hasOwn(meta, HELD_FOR_APPROVAL_META_KEY)) return result;
  const { [HELD_FOR_APPROVAL_META_KEY]: _ours, ...rest } = meta;
  const { _meta: _all, ...others } = result as ToolResultLike;
  return (Object.keys(rest).length > 0 ? { ...others, _meta: rest } : others) as T;
}

/**
 * What a scheduled run's history row says about the calls that were held:
 * each tool by the name it is listed under, with a count when it was held
 * more than once. Null when nothing was held. Tool names only, never an
 * argument. Each tool is under its own reason: a call that would reach
 * someone else, and a step a skill run never takes. A draft, like the
 * sentences above.
 */
export function heldCallsNote(held: Readonly<Record<string, number>>): string | null {
  const named = (never: boolean) =>
    Object.entries(held)
      .filter(([name]) => neverInSkillRun(name) === never)
      .map(([name, count]) => (count > 1 ? `${name} (${count})` : name));
  const reaching = named(false);
  const neverTaken = named(true);
  const parts: string[] = [];
  if (reaching.length > 0) parts.push(`Held back, because it would reach someone other than you: ${reaching.join(", ")}.`);
  if (neverTaken.length > 0) parts.push(`Held back: ${neverTaken.join(", ")}. ${NEVER_REASON}`);
  return parts.length > 0 ? parts.join(" ") : null;
}
