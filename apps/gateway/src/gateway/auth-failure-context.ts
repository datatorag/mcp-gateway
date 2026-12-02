import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { Request } from "express";
import type { McpAuthState } from "./bearer-auth";
import { requestClientIp } from "./client-ip";
import { cleanClientName, cleanUserAgent } from "./untrusted-text";

/**
 * What a refused /mcp request says about its caller (SCRUM-464), for the
 * `mcp_auth_failed` event: enough to tell a scanner from a misconfigured
 * client from a real user with an expired token, and nothing that is a
 * credential or a person.
 *
 * Never a token, a token hash or an email. The peer is never stored raw: it
 * is a salted hash (to count and group distinct callers) and its network
 * prefix (to tell one range from another). The hash is only as private as
 * its salt: an unsalted hash of an IPv4 address reverses by brute force, in
 * at most 256 tries once the /24 is known, so with no salt configured there
 * is no hash at all, only the prefix.
 */
export type AuthFailureDetail =
  | "no_header"
  | "malformed"
  | "unknown_prefix"
  | "expired"
  | "revoked"
  | "wrong_token_kind";

export type AuthFailureContext = {
  path: string;
  /** The JSON-RPC method the refused request carried (SCRUM-518): see
   * `jsonRpcMethod`. The HTTP verb is the event's `http_method`. */
  method: string | null;
  user_agent: string | null;
  client_name: string | null;
  client_version: string | null;
  reason_detail: AuthFailureDetail;
  bearer_present: boolean;
  /** Null when no salt is configured: see the module comment. */
  peer_hash: string | null;
  peer_prefix: string | null;
};

/** The path without its query string, which can carry anything. */
function pathOf(req: Pick<Request, "originalUrl" | "path">): string {
  const raw = (req.originalUrl ?? req.path ?? "").split("?")[0] ?? "";
  return raw.slice(0, 120);
}

/** A method name is short and plain; anything else is not echoed. */
const METHOD_SHAPE = /^[A-Za-z0-9_./$-]{1,64}$/;

/** The JSON-RPC method of a request body, as far as it can be read without
 * reading anything else (SCRUM-518): the method of one message, `batch` for
 * a non-empty array, `unrecognized` for a string that is not method-shaped,
 * and null when there is none (a GET, an empty body). Never params. */
export function jsonRpcMethod(body: unknown): string | null {
  if (Array.isArray(body)) return body.length > 0 ? "batch" : null;
  if (!body || typeof body !== "object") return null;
  const method = (body as { method?: unknown }).method;
  if (typeof method !== "string") return null;
  return METHOD_SHAPE.test(method) ? method : "unrecognized";
}

/** IPv4 to its /24, IPv6 to its /48; null for anything else. */
export function networkPrefix(ip: string): string | null {
  const v = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (isIP(v) === 4) return `${v.split(".").slice(0, 3).join(".")}.0/24`;
  if (isIP(v) === 6) {
    const [head] = v.split("::");
    const groups = head.split(":").filter(Boolean);
    while (groups.length < 3) groups.push("0");
    return `${groups.slice(0, 3).join(":")}::/48`;
  }
  return null;
}

/** A salted hash of the peer, short: for counting, not for finding anyone.
 * Null without a salt, because an unsalted one is the IP in disguise. */
export function peerHash(ip: string, salt: string): string | null {
  if (salt.trim() === "") return null;
  return createHash("sha256").update(`${salt}:${ip}`).digest("hex").slice(0, 16);
}

/** A salted hash of IP plus user agent (SCRUM-481): the distinct id of an
 * unauthenticated discovery, and the property a registration or sign-in
 * carries to join back to one. Null without a salt, like `peerHash`. The
 * user agent is the raw header, capped, so every caller hashes the same
 * string for the same request. */
export function discoveryId(ip: string, userAgent: string | undefined, salt: string): string | null {
  if (salt.trim() === "") return null;
  return createHash("sha256")
    .update(`${salt}:discovery:${ip}|${(userAgent ?? "").slice(0, 512)}`)
    .digest("hex")
    .slice(0, 32);
}

/** Both join keys for a request: `discovery_id` and `peer_hash`. */
export function discoveryKeys(
  req: Request,
  salt: string
): { discovery_id: string | null; peer_hash: string | null } {
  const ip = requestClientIp(req);
  const ua = req.headers["user-agent"];
  return { discovery_id: discoveryId(ip, typeof ua === "string" ? ua : undefined, salt), peer_hash: peerHash(ip, salt) };
}

function detailOf(state: McpAuthState): AuthFailureDetail {
  if (state.header === "missing") return state.authorization === "absent" ? "no_header" : "malformed";
  if (state.emptyToken) return "malformed";
  if (state.auth.ok) throw new Error("detailOf called on an accepted bearer");
  switch (state.auth.reason) {
    case "expired":
      return "expired";
    case "revoked":
      return "revoked";
    case "wrong_token_kind":
      return "wrong_token_kind";
    default:
      // A bearer that matches no token this gateway issued.
      return "unknown_prefix";
  }
}

export function authFailureContext(
  req: Request,
  state: McpAuthState,
  clientInfo: { name?: string; version?: string },
  salt: string
): AuthFailureContext {
  const ip = requestClientIp(req);
  return {
    path: pathOf(req),
    method: jsonRpcMethod(req.body),
    user_agent: cleanUserAgent(req.headers["user-agent"]),
    client_name: cleanClientName(clientInfo.name),
    client_version: cleanClientName(clientInfo.version),
    reason_detail: detailOf(state),
    bearer_present: state.header === "present" && !state.emptyToken,
    peer_hash: peerHash(ip, salt),
    peer_prefix: networkPrefix(ip),
  };
}
