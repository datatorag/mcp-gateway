/**
 * When the page posts an approval answer.
 *
 * A step can hold several calls that each need the person's yes. The runtime
 * asks about them one after another: it asks about the first, and asks about
 * the next only once the first is answered and that answer has reached it.
 * So the page posts an answer when it is given, whatever state the step's
 * other calls are in. A call that has not been asked about yet is waiting
 * its turn, and nothing is waiting on it.
 *
 * THE RULE. The page posts when the last message is the agent's, no card in
 * it is still waiting for an answer, and at least one answer in it was given
 * on this page and has not been posted. Yes and no are both answers.
 *
 * What follows from it:
 *
 * - An answer is posted once. The answers given here and not yet posted are
 *   kept in one record; deciding to post takes them out of it.
 * - An answer the page did not see given is never posted. A conversation
 *   opened again with an answered card in it posts nothing: nobody pressed
 *   anything on this page.
 * - Nothing is posted when nothing new was answered, so a post is never the
 *   cause of the next one.
 * - A new message from the person ends the matter: the last message is then
 *   theirs, and an answer left on an earlier message stays where it is. The
 *   chat route holds the same line: a request answers the cards of its last
 *   message, and an answered card on an earlier one is never acted on.
 *
 * Pure, and no React: the page's wiring is `given` when a card is answered
 * and `shouldSend` as the chat's automatic-send rule.
 */

/** The parts of a message this module reads. */
type PartLike = { type?: unknown; state?: unknown; approval?: unknown };
type MessageLike = { role?: unknown; parts?: readonly unknown[] };

const isToolPart = (part: PartLike): boolean =>
  typeof part.type === "string" && (part.type.startsWith("tool-") || part.type === "dynamic-tool");

const approvalIdOf = (part: PartLike): string | undefined => {
  const approval = part.approval;
  if (typeof approval !== "object" || approval === null) return undefined;
  const id = (approval as { id?: unknown }).id;
  return typeof id === "string" && id !== "" ? id : undefined;
};

/**
 * The answers to post now, by approval id: empty when the page must not
 * post.
 *
 * `unposted` is the record of answers given on this page and not yet
 * posted. Other tool parts in the message, whatever their state, do not
 * count either way.
 */
export function answersToPost(messages: readonly MessageLike[], unposted: ReadonlySet<string>): string[] {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant" || !Array.isArray(last.parts)) return [];
  const toolParts = (last.parts as PartLike[]).filter((part) => typeof part === "object" && part !== null && isToolPart(part));
  // A card still waiting for its answer: the person has more to say first.
  if (toolParts.some((part) => part.state === "approval-requested")) return [];
  const ids: string[] = [];
  for (const part of toolParts) {
    if (part.state !== "approval-responded") continue;
    const id = approvalIdOf(part);
    if (id !== undefined && unposted.has(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

export interface ApprovalAnswerSender {
  /** The person answered this card, here, now. */
  given(approvalId: string): void;
  /** The chat's automatic-send rule. Saying yes takes the answers it posts
   * out of the record, so the same answer is never the reason for a second
   * post. */
  shouldSend(options: { messages: readonly MessageLike[] }): boolean;
  /** Whether the last message holds an answer given here that has not been
   * posted: it is on its way, and the step is not over. */
  holdsUnposted(messages: readonly MessageLike[]): boolean;
}

/** One page's record of the answers given on it, and the rule that reads it. */
export function approvalAnswerSender(): ApprovalAnswerSender {
  const unposted = new Set<string>();
  return {
    given(approvalId) {
      unposted.add(approvalId);
    },
    shouldSend({ messages }) {
      const ids = answersToPost(messages, unposted);
      for (const id of ids) unposted.delete(id);
      return ids.length > 0;
    },
    holdsUnposted(messages) {
      const last = messages[messages.length - 1];
      if (!last || last.role !== "assistant" || !Array.isArray(last.parts)) return false;
      return (last.parts as PartLike[]).some((part) => {
        if (typeof part !== "object" || part === null || !isToolPart(part) || part.state !== "approval-responded") return false;
        const id = approvalIdOf(part);
        return id !== undefined && unposted.has(id);
      });
    },
  };
}
