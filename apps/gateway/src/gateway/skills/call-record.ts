import { notConnectedMarkOf, type NotConnectedMark } from "../not-connected";
import { heldAsNever, isHeldForApproval } from "../held-for-approval";
import { CONNECTOR_REGISTRY } from "../connectors/registry";
import { requiredScopeForTool } from "../scope-grant";
import { crossingSourcesFor } from "../file-crossing";

/**
 * What a scheduled run needs to know about one tool call, read from the
 * UNCAPPED result the gateway's MCP server answered (SCRUM-225).
 *
 * The agent's tool wrapper caps a result for the model, and an oversized
 * one collapses to text with no `_meta` and no error flag. So the wrapper
 * reads the record first and keeps it beside the capped result, keyed by the
 * call's id, in the map a skill run puts on its request context; the engine
 * reads it back. The model sees the capped result only, as it always did.
 */
export type CallRecord = {
  /** The gateway's own not-connected mark, or null. */
  mark: NotConnectedMark | null;
  /** The result's own error flag. */
  isError: boolean;
  /** A tool result object, not an error, with no mark: the call did what it
   * was asked. Anything else (an error, a refusal, a shape with no flag to
   * read) is not a success. */
  succeeded: boolean;
  /** The services and accesses the call exercised (`callUsesOf`). */
  uses: CallUse[];
  /** The gateway refused the call before dispatch because it would reach
   * someone other than the user (`HELD_FOR_APPROVAL_META_KEY`). Read from the
   * gateway's own mark, never from the words. */
  heldForApproval: boolean;
  /** The held call was held as a step a skill run never takes
   * (`HELD_AS_NEVER_META_KEY`), not as one that would reach someone else.
   * Present only when so, and read from the answer, never from the tool's
   * name. */
  heldAsNever?: true;
};

/** One service, and the access within it (our display name for the scope,
 * e.g. `Gmail`; null for a service without per-scope grants). */
export type CallUse = { service: string; access: string | null };

/** The connector a namespaced tool name belongs to, from its plugin slug. */
function serviceOfTool(toolName: string): string | null {
  const i = toolName.indexOf("__");
  if (i === -1) return null;
  const slug = toolName.slice(0, i);
  return CONNECTOR_REGISTRY.find((c) => c.pluginSlug === slug)?.id ?? null;
}

/**
 * What a call exercised: the tool's own service and access, and for a file
 * crossing also each reference's SOURCE service and access (the reference's
 * read tool), because that is what the crossing read on the reference's
 * account. Read from the call's name and arguments only.
 */
export function callUsesOf(toolName: string, args: Record<string, unknown>): CallUse[] {
  const uses: CallUse[] = [];
  const service = serviceOfTool(toolName);
  if (service) uses.push({ service, access: requiredScopeForTool(toolName)?.displayName ?? null });
  const bare = toolName.indexOf("__") === -1 ? null : toolName;
  for (const src of bare ? crossingSourcesFor(bare, args) : []) {
    uses.push({ service: src.service, access: requiredScopeForTool(src.scopeTool)?.displayName ?? null });
  }
  return uses;
}

export function callRecordOf(toolName: string, args: Record<string, unknown>, result: unknown): CallRecord {
  const mark = notConnectedMarkOf(result);
  const isObject = result !== null && typeof result === "object";
  const isError = isObject && (result as { isError?: unknown }).isError === true;
  return {
    mark,
    isError,
    succeeded: isObject && !isError && !mark,
    uses: callUsesOf(toolName, args),
    heldForApproval: isHeldForApproval(result),
    ...(heldAsNever(result) ? { heldAsNever: true as const } : {}),
  };
}
