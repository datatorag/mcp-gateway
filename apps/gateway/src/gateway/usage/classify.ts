export type OutcomeStatus = "success" | "user_error" | "server_error";

/** Where a tool call originated. One event carries both, as an attribute,
 * rather than two event names — see `lib/analytics.ts`. */
export type Surface = "mcp" | "agent";

export interface ClassifyInput {
  thrown: boolean;
  isError?: boolean;
  errorMessage?: string | null;
  /** Which surface the call came through. Both meter and (SCRUM-78) both can
   * claim activation; this survives because it travels onto the event as
   * `surface`, which is what keeps the per-surface cohorts distinguishable. */
  source: Surface;
  toolName?: string;
  /** True when the tool is a gateway built-in (echo, list_connected_accounts —
   * served by this process, no plugin behind them). Built-ins EMIT tool_call
   * like every other tool; their silence was a real regression, and the silence was the
   * defect precisely because it was undocumented — a third built-in inherited
   * it by default. They never METER: the paid tier sells plugin-tool volume,
   * and a connectivity probe is not that. A flag rather than a name list here,
   * so the built-in registry in mcp-server.ts stays the single place that
   * decides what is a built-in and this file cannot drift from it. */
  builtin?: boolean;
  /** The one exception to "built-ins never meter" (SCRUM-420). A built-in
   * that moves a file through the gateway's memory is the same work a
   * plugin crossing is, and is counted as one call like it. Declared on the
   * built-in's own registry entry; absent on every other, which therefore
   * stay unmetered exactly as before. */
  meteredBuiltin?: boolean;
  /** The gateway refused the call because the provider is not connected or
   * its connection is broken (SCRUM-466): a user error that never reached a
   * provider, so it never uses the allowance. */
  notConnected?: boolean;
  /** The call waits for the user's approval ("Ask me first"), or they said
   * no: it reached no provider, so it never uses the allowance. */
  heldForUser?: boolean;
  /** What the plugin said about a failed call, read from the result's
   * `_meta` by `pluginFailureOf` (SCRUM-154). Absent for the gateway's own
   * refusals and for a result without the field: those stay user errors. */
  failure?: PluginFailure | null;
  /** True when the account holds every scope the gateway requests for its
   * service. A provider's insufficient-scope refusal is then for a scope we
   * never asked for, which is our failure, not the user's choice. */
  grantComplete?: boolean;
}

/** The key each plugin's `error-meta.ts` writes under. */
export const PLUGIN_ERROR_META_KEY = "datatorag.com/error";

const FAILURE_KINDS = ["http", "transient", "unreachable", "crash", "refused", "unknown_tool"] as const;

/** A refusal the plugin can name as the user's account being unable to serve
 * the call at all, in the class of not-connected (SCRUM-536, ruled by HQ):
 * a user error that is never metered, which the `tool_call` event names as
 * its `failure_reason`. A closed list, because the value goes to PostHog: a
 * code we chose, never provider text. A plugin writes it as `fault` beside
 * the provider's own reason on an http failure; a fault this list does not
 * hold is dropped, so the call is classified as it was before. gws-mcp's
 * `error-meta.ts` holds the same list.
 *
 *   no_mailbox   a Google account with no Gmail (Gmail's 400
 *                failedPrecondition "Mail service not enabled")
 */
export const USER_FAULTS = ["no_mailbox"] as const;
export type UserFault = (typeof USER_FAULTS)[number];

/** The provider status each fault is emitted with, and the only one it counts
 * at: Gmail's no-mailbox refusal is a 400. A fault paired with another
 * status is classified as if it were absent. */
const USER_FAULT_STATUS: Readonly<Record<UserFault, number>> = { no_mailbox: 400 };

/** Mirrors `ErrorMeta` in each plugin's `error-meta.ts`. */
export type PluginFailure = {
  kind: (typeof FAILURE_KINDS)[number];
  status?: number;
  reason?: string;
  /** Read only on an http failure; see `USER_FAULTS`. */
  fault?: UserFault;
};

/** The plugin's statement about a failed result, or null when it made none
 * or made one this gateway does not know. */
export function pluginFailureOf(result: unknown): PluginFailure | null {
  const meta = (result as { _meta?: Record<string, unknown> } | null)?._meta;
  const raw = meta?.[PLUGIN_ERROR_META_KEY] as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== "object") return null;
  const kind = raw.kind as PluginFailure["kind"];
  if (!FAILURE_KINDS.includes(kind)) return null;
  return {
    kind,
    ...(Number.isInteger(raw.status) ? { status: raw.status as number } : {}),
    ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
    ...(typeof raw.fault === "string" && (USER_FAULTS as readonly string[]).includes(raw.fault)
      ? { fault: raw.fault as UserFault }
      : {}),
  };
}

/** Why a connector fault happened, as the plugin names it in a `crash`
 * failure's `reason` (gws-mcp's `connector-fault.ts` holds the same list):
 * a file the tool does not read, and an answer larger than one call may
 * return. A closed list because the value goes to PostHog as the
 * `tool_call` event's `failure_reason`: a fixed code we chose, never text a
 * provider wrote. A reason the plugin adds is dropped here until it is added
 * to this list too. */
export const FAILURE_REASONS = ["unsupported_type", "response_too_large"] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

/** The code the `tool_call` event carries as `failure_reason`: an http
 * failure's `fault` from `USER_FAULTS` (SCRUM-536), or a crash's reason from
 * `FAILURE_REASONS`, else null. Never an http failure's `reason`, which is the
 * provider's own words (Google's `insufficientPermissions`), not a code of
 * ours. There is no usage_events column for it: these failures are never
 * metered, and an unmetered call writes no usage row, so the event is its
 * only home. */
export function failureReasonOf(failure: PluginFailure | null | undefined): FailureReason | UserFault | null {
  const fault = userFaultOf(failure);
  if (fault) return fault;
  if (failure?.kind !== "crash" || typeof failure.reason !== "string") return null;
  return (FAILURE_REASONS as readonly string[]).includes(failure.reason) ? (failure.reason as FailureReason) : null;
}

/** The user fault an http failure names, when it is on `USER_FAULTS` and
 * the failure's status is the one that fault is emitted with. */
function userFaultOf(failure: PluginFailure | null | undefined): UserFault | null {
  if (failure?.kind !== "http" || typeof failure.fault !== "string") return null;
  if (!(USER_FAULTS as readonly string[]).includes(failure.fault)) return null;
  return failure.status === USER_FAULT_STATUS[failure.fault] ? failure.fault : null;
}

/** Google's reasons for a token that lacks the scope a call needs, as its two
 * error formats spell them. */
const SCOPE_REASONS = new Set(["insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"]);

/** A plugin's structured failure that says Google refused the call for a
 * scope the token lacks: HTTP 403 with one of Google's scope reasons. */
export function isScopeRefusal(f: PluginFailure | null | undefined): boolean {
  return f?.kind === "http" && f.status === 403 && SCOPE_REASONS.has(f.reason ?? "");
}

/** A failure on our side or the provider's, never charged to the user: an
 * upstream 5xx or 429, a request that never arrived, a plugin that broke, a
 * tool the plugin does not serve, or a scope the gateway never requests. A
 * bad argument, a declined permission, a not-found and any other provider
 * 4xx are the request's own. */
function ourFailure(input: ClassifyInput): boolean {
  const f = input.failure;
  if (!f) return false;
  switch (f.kind) {
    case "transient":
    case "unreachable":
    case "crash":
    case "unknown_tool":
      return true;
    case "http":
      if (f.status === undefined) return false;
      if (f.status === 429 || f.status >= 500) return true;
      return input.grantComplete === true && isScopeRefusal(f);
    case "refused":
      return false;
  }
}

export interface ClassifyResult {
  status: OutcomeStatus;
  meter: boolean;
}

const NON_METERED_TOOLS = new Set(["gws_auth_setup", "gws_auth_refresh"]);

/* BOTH SURFACES METER, which reverses what this file used to do: the agent
 * surface returned meter:false and so wrote no usage row at all.
 *
 * The reason is pricing integrity rather than cost. The paid tier sells volume
 * and nothing else, so a surface that does not meter is a volume path that
 * does not count, which removes the only thing that tier has to sell. It cost
 * nothing while the agent was unreachable; it stops being free the moment the
 * agent is the front door.
 *
 * What did NOT change: a call we broke ourselves is still never metered, and
 * the auth tools are still never metered. A call we broke includes one the
 * plugin answered with a failure on our side (SCRUM-154, `ourFailure`). */

export function classifyOutcome(input: ClassifyInput): ClassifyResult {
  const isNonMeteredTool = input.toolName
    ? NON_METERED_TOOLS.has(input.toolName)
    : false;
  const meterable = !isNonMeteredTool && (!input.builtin || input.meteredBuiltin === true);

  if (input.thrown) {
    return { status: "server_error", meter: false };
  }
  if (input.isError) {
    if (ourFailure(input)) return { status: "server_error", meter: false };
    if (input.notConnected || input.heldForUser) return { status: "user_error", meter: false };
    // SCRUM-536: the account can never serve the call, the not-connected class.
    if (userFaultOf(input.failure)) return { status: "user_error", meter: false };
    return {
      status: "user_error",
      meter: meterable,
    };
  }
  return {
    status: "success",
    meter: meterable,
  };
}
