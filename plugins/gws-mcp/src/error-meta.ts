import { GwsApiError, GwsUnreachableError, TransientGwsError } from "./google-api/errors.js";
import { ConnectorFaultError, type FailureReason } from "./connector-fault.js";
import { isNoMailbox } from "./tools/no-mailbox.js";

export { ConnectorFaultError, FAILURE_REASONS, type FailureReason } from "./connector-fault.js";

/**
 * What a failed call says about whose failure it was, in the result's `_meta`
 * (SCRUM-154). The gateway meters a refusal of the request and does not meter
 * a failure on our side or the provider's; it decides from this field, never
 * from the words, which are written for a person and change.
 *
 * The plugin states what happened. Which side that puts the failure on is
 * the gateway's rule, in one place (`usage/classify.ts`).
 *
 * The same module lives in each plugin: the plugins share no package.
 */
export const ERROR_META_KEY = "datatorag.com/error";

/** A refusal that names the user's account as unable to serve the call at
 * all, in the class of not-connected (SCRUM-536, ruled by HQ): the gateway
 * does not meter it and puts the code on the `tool_call` event as its
 * `failure_reason`. A closed list, held the same in the gateway
 * (`USER_FAULTS` in `apps/gateway/src/gateway/usage/classify.ts`), which
 * drops a fault it does not know.
 *
 *   no_mailbox   a Google account with no Gmail (`isNoMailbox`)
 */
export const USER_FAULTS = ["no_mailbox"] as const;
export type UserFault = (typeof USER_FAULTS)[number];

export type ErrorMeta =
  /** The provider answered with an HTTP error. `reason` is the provider's
   * own; `fault`, when present, is ours. */
  | { kind: "http"; status: number; reason?: string; fault?: UserFault }
  /** A failure known to pass on a retry: the provider's 5xx or rate refusal,
   * or the path to it. */
  | { kind: "transient"; status?: number }
  /** The request never reached the provider. */
  | { kind: "unreachable" }
  /** The plugin itself failed: a bug, not an answer. Or the connector's own
   * limit (`ConnectorFaultError`), which then names it in `reason`, a code
   * from `FAILURE_REASONS`. */
  | { kind: "crash"; reason?: FailureReason }
  /** The plugin refused the request before sending it: a bad argument. */
  | { kind: "refused" }
  /** The gateway asked for a tool this plugin does not serve. */
  | { kind: "unknown_tool" };

/** Thrown by the runtime rather than by our own refusals: a bug. */
const CRASH_TYPES = [TypeError, ReferenceError, RangeError, SyntaxError, EvalError];

export function errorMetaFor(err: unknown): ErrorMeta {
  if (err instanceof ConnectorFaultError) return { kind: "crash", reason: err.reason };
  if (err instanceof GwsApiError) {
    return {
      kind: "http",
      status: err.status,
      ...(err.reason ? { reason: err.reason } : {}),
      ...(isNoMailbox(err) ? { fault: "no_mailbox" as const } : {}),
    };
  }
  if (err instanceof TransientGwsError) {
    return { kind: "transient", ...(err.status !== undefined ? { status: err.status } : {}) };
  }
  if (err instanceof GwsUnreachableError) return { kind: "unreachable" };
  if (!(err instanceof Error)) return { kind: "crash" };
  if (err.name === "TimeoutError" || err.name === "AbortError") return { kind: "unreachable" };
  // `fetch` rejects with a TypeError that carries the network failure as its cause.
  if (err instanceof TypeError && err.cause !== undefined) return { kind: "unreachable" };
  if (CRASH_TYPES.some((t) => err instanceof t)) return { kind: "crash" };
  return { kind: "refused" };
}

/** The `_meta` a failed result carries. */
export function errorMetaField(meta: ErrorMeta): { [ERROR_META_KEY]: ErrorMeta } {
  return { [ERROR_META_KEY]: meta };
}
