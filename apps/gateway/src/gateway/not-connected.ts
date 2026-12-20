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

export const NOT_CONNECTED_REASONS = ["not_connected", "no_such_account", "reconnect", "missing_scope"] as const;
export type NotConnectedReason = (typeof NOT_CONNECTED_REASONS)[number];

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
 * is missing or dead (SCRUM-225), as `_meta[NOT_CONNECTED_META_KEY]` =
 * `{ service, reason }`. It is what pauses a schedule with "reconnect", and
 * nothing else does: result text can be a plugin's or a vendor's words, and
 * a vendor could write any sentence.
 *
 * The CallTool dispatch sets it on its own answers only: no connection, an
 * account named on the call that is not connected, and a refresh the
 * provider refused for good (before the call, or after a provider 401). It is
 * not set for a missing scope (the account works) or for a 401 whose refresh
 * settled nothing (the grant may be fine). The file crossing sets it on its
 * refusal for a reference naming an account that is not connected. Every
 * result that came from somewhere else has the key taken out before it is
 * handed on (`withoutNotConnectedMark`), so no plugin or vendor can set it.
 */
export const NOT_CONNECTED_META_KEY = "datatorag.com/not-connected";

type ToolResultLike = { _meta?: Record<string, unknown>; [key: string]: unknown };

/** The result with the mark added beside whatever `_meta` it carries. */
export function markNotConnected<T extends ToolResultLike>(result: T, service: string, reason: NotConnectedReason): T {
  return { ...result, _meta: { ...(result._meta ?? {}), [NOT_CONNECTED_META_KEY]: { service, reason } } };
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

/** The service a tool result's mark names, or null. */
export function notConnectedServiceOf(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const meta = (result as ToolResultLike)._meta;
  // An own key only, as the strip checks: an inherited mark is not one the
  // gateway wrote.
  if (!meta || typeof meta !== "object" || !Object.hasOwn(meta, NOT_CONNECTED_META_KEY)) return null;
  const mark = (meta as Record<string, unknown>)[NOT_CONNECTED_META_KEY];
  const service = mark && typeof mark === "object" ? (mark as { service?: unknown }).service : undefined;
  return typeof service === "string" && SERVICE_ID.test(service) ? service : null;
}
