import { outwardRuleFor } from "@/gateway/outward-targets";

/**
 * Who a call reaches, for the approval card.
 *
 * The card's one-line summary of the arguments is cut short, and a cut can
 * fall before a recipient. These lines are the arguments that name who the
 * call reaches, each whole: the target fields the tool's rule lists in
 * `gateway/outward-targets.ts`, in the rule's order. A tool whose rule lists
 * none, and a tool with no rule, adds nothing.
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

/** The text of one target field, or null when it names nobody. */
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
  const lines: RecipientLine[] = [];
  for (const { field } of rule.targets) {
    if (!Object.hasOwn(input, field)) continue;
    const value = fieldText((input as Record<string, unknown>)[field]);
    if (value !== null) lines.push({ field, value });
  }
  return lines;
}
