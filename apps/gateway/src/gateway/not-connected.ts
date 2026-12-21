/**
 * One shape for every tool call refused because a provider is not connected,
 * or its connection is broken (SCRUM-466).
 *
 * The gateway refuses before a plugin is reached, so the plugins' own
 * no-token messages are never the ones a user sees; this is the one place
 * all three providers' refusals come from. The text is the existing sentence
 * for the case, then the connect link. Structured content carries the same as
 * fields, for a client that reads them. On the dashboard agent's surface there
 * is no link: the agent offers its own connect card, so its text is today's.
 *
 * What a scheduled run reads is not the text but the mark below, which only
 * the gateway writes (SCRUM-225).
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AmbiguousAccount, RefreshFailed, ResolvedServiceToken } from "./service-token";

export const NOT_CONNECTED_REASONS = ["not_connected", "no_such_account", "reconnect", "missing_scope"] as const;
export type NotConnectedReason = (typeof NOT_CONNECTED_REASONS)[number];

/**
 * Whether a token resolution is the gateway's own "not connected" outcome,
 * and which: no token for the service (`not_connected`, or
 * `no_such_account` when the call named one), or a refresh the provider
 * refused for good (`reconnect`). Null for everything else: a token, a
 * value naming more than one account, and a refresh the provider did not
 * answer, none of which says the connection is missing or dead.
 *
 * One decision for the CallTool dispatch and the file crossing's source, so
 * the two cannot disagree about what pauses a schedule.
 */
export function notConnectedReasonFor(
  resolution: ResolvedServiceToken | AmbiguousAccount | RefreshFailed | null | undefined,
  accountNamed: boolean
): Exclude<NotConnectedReason, "missing_scope"> | null {
  if (resolution && "ambiguous" in resolution) return null;
  if (resolution && "refreshFailed" in resolution) return resolution.reconnectNeeded ? "reconnect" : null;
  if (resolution?.token) return null;
  return accountNamed ? "no_such_account" : "not_connected";
}

/** The words before the link. */
export const CONNECT_LINK_LEAD = "Connect it here:";

/** The marker a gateway not-connected refusal carries in its tracked error
 * message, beside the missing-scope marker the scope refusal already uses. */
export const NOT_CONNECTED_ERROR_MARKER = "[not-connected]";

export function notConnectedResult(input: {
  service: string;
  reason: NotConnectedReason;
  sentence: string;
  link: string | null;
}): CallToolResult {
  if (input.link === null) {
    return { content: [{ type: "text", text: input.sentence }], isError: true };
  }
  return {
    content: [{ type: "text", text: `${input.sentence} ${CONNECT_LINK_LEAD} ${input.link}` }],
    structuredContent: {
      error: "not_connected",
      reason: input.reason,
      provider: input.service,
      next: "connect",
      connect_url: input.link,
    },
    isError: true,
  };
}

/**
 * The gateway's own mark that a call failed because a service's connection
 * is missing, dead or short of a permission (SCRUM-225), as
 * `_meta[NOT_CONNECTED_META_KEY]` = `{ service, reason, access? }`. It is what
 * pauses a schedule, and nothing else does: result text can be a plugin's or
 * a vendor's words, and a vendor could write any sentence.
 *
 * The CallTool dispatch sets it on its own answers only: no connection, an
 * account named on the call that is not connected, a refresh the provider
 * refused for good (before the call, or after a provider 401), and a missing
 * scope, which also names the access to grant (`access`, our own display
 * name for the scope) and the account the gateway resolved (`account`). A
 * Google 403 after the call is marked as a missing scope only on our own
 * plugin's structured failure, never on its words. It is not set for a 401 whose refresh settled nothing
 * (the grant may be fine) or for a refresh the provider did not answer. The
 * file crossing sets it on its source refusal when the gateway's resolution
 * says the source account is not connected or its grant is dead
 * (`notConnectedReasonFor`, the decision the dispatch makes too), with or
 * without an account on the reference, and on its source scope refusal as a
 * missing scope with the access. Every
 * result that came from somewhere else has the key taken out before it is
 * handed on (`withoutNotConnectedMark`), so no plugin or vendor can set it.
 */
export const NOT_CONNECTED_META_KEY = "datatorag.com/not-connected";

/** What the mark says: the service, why, and for a missing scope the access
 * the user is asked to grant, when it is known. */
export type NotConnectedMark = {
  service: string;
  reason: NotConnectedReason;
  /** For a missing scope: the access to grant, our display name for it. */
  access?: string;
  /** For a missing scope: the account the gateway resolved for the call,
   * never text from a result. */
  account?: string;
};

type ToolResultLike = { _meta?: Record<string, unknown>; [key: string]: unknown };

/** The result with the mark added beside whatever `_meta` it carries. */
export function markNotConnected<T extends ToolResultLike>(
  result: T,
  service: string,
  reason: NotConnectedReason,
  /** For a missing scope only: the access and the resolved account. */
  scope: { access?: string; account?: string | null } = {}
): T {
  const extra =
    reason === "missing_scope"
      ? { ...(scope.access ? { access: scope.access } : {}), ...(scope.account ? { account: scope.account } : {}) }
      : {};
  const mark: NotConnectedMark = { service, reason, ...extra };
  return { ...result, _meta: { ...(result._meta ?? {}), [NOT_CONNECTED_META_KEY]: mark } };
}

/** The result with any mark removed and every other `_meta` key kept: for a
 * result the gateway did not write. */
export function withoutNotConnectedMark<T>(result: T): T {
  const meta = (result as ToolResultLike | null)?._meta;
  if (!meta || typeof meta !== "object" || !Object.hasOwn(meta, NOT_CONNECTED_META_KEY)) return result;
  const { [NOT_CONNECTED_META_KEY]: _ours, ...rest } = meta;
  const { _meta: _all, ...others } = result as ToolResultLike;
  return (Object.keys(rest).length > 0 ? { ...others, _meta: rest } : others) as T;
}

const SERVICE_ID = /^[a-z0-9-]+$/;
/** An access name as the scope table writes one ("Gmail", "Drive"). A
 * value that does not read as one is dropped, and the words fall back to
 * "a permission". */
const ACCESS_NAME = /^[A-Za-z][A-Za-z ]{0,39}$/;
/** An account as the gateway stores one: an address, no space and no
 * control character. Whatever renders it still escapes it. */
const ACCOUNT_NAME = /^[^\s\p{Cc}\p{Cf}]{1,254}$/u;

/** The mark a tool result carries, or null. A mark with no reason this
 * module knows reads as a reconnect, which is what a mark naming only a
 * service always meant. */
export function notConnectedMarkOf(result: unknown): NotConnectedMark | null {
  if (!result || typeof result !== "object") return null;
  const meta = (result as ToolResultLike)._meta;
  // An own key only, as the strip checks: an inherited mark is not one the
  // gateway wrote.
  if (!meta || typeof meta !== "object" || !Object.hasOwn(meta, NOT_CONNECTED_META_KEY)) return null;
  const mark = (meta as Record<string, unknown>)[NOT_CONNECTED_META_KEY];
  if (!mark || typeof mark !== "object") return null;
  const { service, reason, access, account } = mark as {
    service?: unknown;
    reason?: unknown;
    access?: unknown;
    account?: unknown;
  };
  if (typeof service !== "string" || !SERVICE_ID.test(service)) return null;
  const known = (NOT_CONNECTED_REASONS as readonly unknown[]).includes(reason)
    ? (reason as NotConnectedReason)
    : "reconnect";
  return {
    service,
    reason: known,
    ...(known === "missing_scope" && typeof access === "string" && ACCESS_NAME.test(access) ? { access } : {}),
    ...(known === "missing_scope" && typeof account === "string" && ACCOUNT_NAME.test(account) ? { account } : {}),
  };
}

/** The service a tool result's mark names, or null. */
export function notConnectedServiceOf(result: unknown): string | null {
  return notConnectedMarkOf(result)?.service ?? null;
}
