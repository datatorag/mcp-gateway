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
 * rule.
 *
 * Pure, and text only: a value is handed on as a string for the card to show
 * as text. The label is the argument's own name.
 */
export type RecipientLine = { field: string; value: string };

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
  if (rule?.kind !== "own-address") return [];
  if (typeof input !== "object" || input === null || Array.isArray(input)) return [];
  const fields = [...rule.targets.map((target) => target.field), ...(rule.when ?? []).flatMap((condition) => condition.reads)];
  const lines: RecipientLine[] = [];
  for (const field of fields) {
    if (!Object.hasOwn(input, field)) continue;
    const value = fieldText((input as Record<string, unknown>)[field]);
    if (value !== null) lines.push({ field, value });
  }
  return lines;
}
