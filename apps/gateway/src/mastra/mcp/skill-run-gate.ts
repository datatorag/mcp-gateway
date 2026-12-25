import { getEnv } from "@datatorag-mcp/config";
import { BUILT_IN_TOOLS } from "@/gateway/mcp-server";
import { addressesNamed, comparableAddress, neverInSkillRun, outwardRuleFor } from "@/gateway/outward-targets";
import { classifyWrite } from "@/gateway/playground/tools";

/**
 * Approval policy for a SKILL RUN (SCRUM-223, SCRUM-225).
 *
 * A skill run works without stopping, with one exception: a call that
 * reaches anyone other than the user needs a person, and does not go out on
 * the run's own say. In a run nobody is watching, nothing prompts and
 * nothing is suspended: the tool wrapper (`wrapMcpTools` in `client.ts`)
 * refuses such a call before it is dispatched, with the fixed answer in
 * `gateway/held-for-approval.ts`. In a run a person started and is watching,
 * and with `skillRunApprovalCardOn`, such a call waits for their answer on
 * the approval card instead, as a write does in an ordinary conversation.
 *
 * What needs a person: a send, a share, an invitation, a post, or a comment
 * that goes to someone else, and any call whose reach cannot be read from
 * its arguments, such as sending a stored draft or changing an event that
 * already has guests.
 *
 * What stays automatic: every read; work on the user's own things (a draft,
 * a label, a document, a task); and a send whose every recipient is one of
 * the user's own addresses, such as a digest a skill mails to its owner.
 *
 * What a skill run never does: a call the table classes `never`
 * (`skillRunNeverRuns`). It is held back in every skill run, watched or not,
 * and no card asks about it, because no answer would let it through.
 *
 * It fails closed. A write tool the table does not know needs a person. So
 * does a call whose arguments cannot be read as naming only the user: a
 * recipient field in the wrong shape, an address that does not parse, a
 * required recipient left out, or an argument the table has no reading for.
 * An address is the user's own only when it equals, whatever its case, the
 * address of one of their connected accounts or their sign-in address. A
 * plus address or a dotted spelling of one is a different address.
 *
 * Which tool is which is ONE table, `gateway/outward-targets.ts`, one line
 * per write tool. This file holds the decision and knows no tool by name.
 */

/** The approval a skill run's tools are wrapped with when it refuses: none,
 * so the runtime never suspends one. A call that needs a person is refused
 * inside the wrapper's `execute` instead, on `skillRunNeedsPerson`. */
export function skillRunApproval(_toolName: string): boolean {
  return false;
}

/**
 * Whether a skill run a person started and is watching asks them through
 * the approval card, where a run nobody is watching refuses. One switch,
 * `SKILL_RUN_APPROVAL_CARD` in the config, off by default, and this is the
 * one place it is read. With it off a watched run refuses too.
 */
export function skillRunApprovalCardOn(): boolean {
  return getEnv().SKILL_RUN_APPROVAL_CARD === true;
}

/** Declared approvals for the gateway built-ins, read the way the ordinary
 * write gate reads them (`requireApprovalFor` in `client.ts`). */
const BUILTIN_APPROVAL: ReadonlyMap<string, "read" | "write"> = new Map(
  BUILT_IN_TOOLS.map((t) => [t.definition.name, t.approval])
);

/** The object of arguments a tool call carries, and nothing dressed as one. */
function isArguments(input: unknown): input is Readonly<Record<string, unknown>> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const prototype = Object.getPrototypeOf(input);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Whether a call in a skill run needs a person's approval before it runs.
 *
 * `name` is the name the tool is listed under (`<plugin slug>__<tool>`, or a
 * built-in's bare name), `input` the call's arguments, and `own` the user's
 * own addresses as `ownAddresses` builds them.
 */
export function skillRunNeedsPerson(name: string, input: unknown, own: ReadonlySet<string>): boolean {
  // A gateway built-in declares what it is. A skill run is never offered one
  // that writes, so a call to one is not a call this rule expected.
  const builtin = BUILTIN_APPROVAL.get(name);
  if (builtin !== undefined) return builtin === "write";
  // What the ordinary write gate lets through is a read here too.
  if (!classifyWrite(name)) return false;

  const rule = outwardRuleFor(name);
  if (rule === undefined) return true;
  if (rule.kind === "own-work") return false;
  // A call a skill run never makes is not one it makes on its own either.
  if (rule.kind === "always" || rule.kind === "never") return true;

  if (!isArguments(input)) return true;
  try {
    const named = addressesNamed(rule, input);
    return named === null || named.some((address) => !own.has(address));
  } catch {
    return true;
  }
}

/**
 * Whether a skill run never makes a call to this tool: the table classes it
 * `never`. Such a call is held back in every skill run, watched or not, with
 * the approval card on or off, and no approval lets it through, so nothing
 * asks about it. Decided by the tool's name alone: no argument changes it.
 *
 * The reason is the run's own shape. In a skill run the user's own work, a
 * rename or a move to the Trash among it, runs with no card. A card on a
 * later step would then show a name the run itself may have set, which is no
 * person's confirmation. In an ordinary conversation every write asks.
 */
export function skillRunNeverRuns(name: string, input?: unknown): boolean {
  return neverInSkillRun(name, input);
}

/**
 * The user's own addresses, in the form the rule compares: the addresses of
 * their connected accounts and their sign-in address, trimmed and
 * lowercased, without the empty ones. An address that cannot be compared
 * safely is left out, so nothing matches it.
 */
export function ownAddresses(
  accountAddresses: readonly (string | null | undefined)[],
  signInAddress: string | null | undefined
): ReadonlySet<string> {
  const own = new Set<string>();
  for (const value of [...accountAddresses, signInAddress]) {
    const address = typeof value === "string" ? comparableAddress(value.trim()) : null;
    if (address !== null) own.add(address);
  }
  return own;
}
