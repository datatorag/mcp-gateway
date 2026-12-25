import { outwardRuleFor } from "@/gateway/outward-targets";

/**
 * Who a call reaches, for the approval card.
 *
 * The card's one-line summary of the arguments is cut short, and a cut can
 * fall before a recipient. These lines are the arguments the call's reach
 * depends on, each whole, as the tool's rule lists them in
 * `gateway/outward-targets.ts`: first the target fields, which name who the
 * call reaches, then the arguments the rule's conditions read, such as a
 * room, a calendar, or a comment posted with a link. Both in the rule's
 * order.
 *
 * A tool whose reach is not in its arguments adds nothing: one that always
 * reaches other people, one that is the user's own work, and one with no
 * rule. The exception is a tool that always needs a person, or that a skill
 * run never calls, and whose rule
 * names the arguments that say what it acts on (`shows`): those are shown
 * whole, in the rule's order, because the approval is about them. Deleting
 * a file or folder for good shows the item's id and the name the caller
 * expects. Such a rule may also carry one fixed line (`note`), shown last
 * under the label `note` whatever the arguments are: the delete's says what
 * a folder takes with it, because no argument says whether the id is a
 * folder's and nothing asks Drive before the card is shown.
 *
 * Pure, and text only: a value is handed on as a string for the card to show
 * as text. The label is the argument's own name, or `note` for a fixed line.
 */
export type RecipientLine = { field: string; value: string };

/** The label a rule's fixed line is shown under. */
const NOTE_LABEL = "note";

/** One value as text, whole. A string is itself; anything else is written
 * as it was given. */
function asText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** The text of one field, or null when it holds nothing. */
function fieldText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value.trim() === "" ? null : value;
  if (Array.isArray(value)) return value.length === 0 ? null : value.map(asText).join(", ");
  return asText(value);
}

export function recipientLines(toolName: string, input: unknown): RecipientLine[] {
  const rule = outwardRuleFor(toolName);
  const fields =
    rule?.kind === "own-address"
      ? [...rule.targets.map((target) => target.field), ...(rule.when ?? []).flatMap((condition) => condition.reads)]
      : rule?.kind === "always" || rule?.kind === "never"
        ? (rule.shows ?? [])
        : [];
  const lines: RecipientLine[] = [];
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    for (const field of fields) {
      if (!Object.hasOwn(input, field)) continue;
      const value = fieldText((input as Record<string, unknown>)[field]);
      if (value !== null) lines.push({ field, value });
    }
  }
  // The rule's fixed line, last, and whatever the arguments are.
  if ((rule?.kind === "always" || rule?.kind === "never") && rule.note !== undefined) lines.push({ field: NOTE_LABEL, value: rule.note });
  return lines;
}
