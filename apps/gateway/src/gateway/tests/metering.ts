import { classifyOutcome, failureReasonOf, pluginFailureOf, type FailureReason, type OutcomeStatus, type UserFault } from "../usage/classify";
import type { ToolResult } from "./types";

/**
 * What the CallTool dispatch records for a plugin tool's result: its
 * status, whether it counts against the plan, and the `failure_reason` the
 * `tool_call` event carries.
 *
 * Read from the result the case received, through the gateway's own
 * `pluginFailureOf`, `classifyOutcome` and `failureReasonOf`, the same three
 * functions the dispatch and `track.ts` call on the same result. The gateway
 * passes a plugin's error marker in `_meta` through to the client unchanged
 * (it removes only the not-connected mark, which plugins may not set), so a
 * case that reads it here reads what the dispatch read. It does not read the usage
 * table or the analytics event: a run writes neither where a case can see
 * them, and the runner has no other way to ask. What it cannot show is a
 * dispatch that classified on something other than this result; the dispatch
 * itself is pinned by the classify and track tests.
 *
 * For a plugin tool whose call reached its plugin, and that the gateway did
 * not refuse first (a gateway refusal carries no plugin statement, and its
 * own rule, such as not-connected, is not applied here).
 */
export function meteringOf(
  tool: string,
  result: ToolResult & { _meta?: unknown }
): { status: OutcomeStatus; meter: boolean; failureReason: FailureReason | UserFault | null } {
  const failure = result.isError ? pluginFailureOf(result) : null;
  const { status, meter } = classifyOutcome({ thrown: false, isError: result.isError, source: "mcp", toolName: tool, failure });
  return { status, meter, failureReason: failureReasonOf(failure) };
}
