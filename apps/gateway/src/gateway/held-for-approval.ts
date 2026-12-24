/**
 * The answer a skill run gets for a call it may not make on its own: one that
 * would reach someone other than the user (`skillRunNeedsPerson` in
 * `mastra/mcp/skill-run-gate.ts`). The agent's tool wrapper answers with it
 * instead of calling the tool, so nothing is sent and nothing changes.
 *
 * It is a failed tool call in the shape every other one has: one text block
 * and the error flag. The sentence is fixed and carries nothing of the call.
 * What the gateway reads afterwards is the mark below, never the words: a
 * plugin or a vendor can write any sentence.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** What the model is told. A draft, kept in this one place. */
export const HELD_FOR_APPROVAL_MESSAGE =
  "Not sent. This would reach someone other than you, and a skill run does not do that on its own. Nothing was sent or changed. Do not retry it or send it another way; tell the user what was held back and that they can do it from an ordinary conversation.";

/**
 * The gateway's own mark that a call was held, as
 * `_meta[HELD_FOR_APPROVAL_META_KEY]` = `true`. Only the tool wrapper writes
 * it, on its own refusal, and in a skill run it takes the key out of every
 * answer that came from a tool (`withoutHeldForApprovalMark`), so no plugin
 * or vendor can set it.
 */
export const HELD_FOR_APPROVAL_META_KEY = "datatorag.com/held-for-approval";

type ToolResultLike = { _meta?: Record<string, unknown>; [key: string]: unknown };

/** The refusal: the fixed sentence, the error flag, and the mark. */
export function heldForApprovalResult(): CallToolResult {
  return {
    content: [{ type: "text", text: HELD_FOR_APPROVAL_MESSAGE }],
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
 * argument. A draft, like the sentence above.
 */
export function heldCallsNote(held: Readonly<Record<string, number>>): string | null {
  const names = Object.entries(held).map(([name, count]) => (count > 1 ? `${name} (${count})` : name));
  if (names.length === 0) return null;
  return `Held back, because it would reach someone other than you: ${names.join(", ")}.`;
}
