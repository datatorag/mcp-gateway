import { ORGANIZATION_CODE_PATTERN } from "./organization-code";

/**
 * Which space a request is addressed to, and the addresses of an
 * organization. This file is the one place that knows how an address names
 * an organization: `spaceFromRequest` reads it and the builders below write
 * it. Everything else takes the resolved space or calls a builder, so a
 * second way of addressing an organization is a change to this file alone.
 * A test reads the gateway's source and fails on any other file that spells
 * the path prefix, and on any read of the request's host that it does not
 * already list with its reason.
 */

/** The space a request is addressed to: the personal one, or the organization
 * whose code its address carries. */
export type RequestSpace = { kind: "personal" } | { kind: "organization"; code: string };

const PERSONAL: RequestSpace = Object.freeze({ kind: "personal" });

/** The path segment that puts an organization's code in an address. */
const PREFIX = "/o";

/**
 * The well-known documents a client asks for with the resource's or the
 * issuer's path appended to the name (RFC 9728 and RFC 8414), so the
 * organization's prefix follows the name. The names are the ones the
 * personal space serves.
 */
const PROTECTED_RESOURCE = "/.well-known/oauth-protected-resource";
const AUTHORIZATION_SERVER = "/.well-known/oauth-authorization-server";

/**
 * How a path addressed to an organization opens: the prefix first, or first
 * after one of the two well-known names. Each is compared as plain text. No
 * pattern is built from them, so no character in a name (the dot in
 * `.well-known`) can stand for another.
 */
const OPENINGS = [`${PREFIX}/`, `${PROTECTED_RESOURCE}${PREFIX}/`, `${AUTHORIZATION_SERVER}${PREFIX}/`];

/**
 * The space a request is addressed to. It reads the request's path and
 * nothing else: no database, no header, no cookie. It says where the request
 * was sent, never whether that organization exists or is open.
 *
 * `/o/<code>` and anything under it is that organization, and so are the two
 * well-known addresses the builders below make. Everything else is the
 * personal space, including a path whose code is not well shaped.
 *
 * The path is read as it was written. Nothing is decoded, lowercased, or
 * tidied, so a spelling a router would forgive (another letter case, a
 * doubled slash, a percent escape) is the personal space here, where no
 * route answers it.
 *
 * It never throws.
 */
export function spaceFromRequest(req: { originalUrl: string }): RequestSpace {
  const target: unknown = req?.originalUrl;
  if (typeof target !== "string") return PERSONAL;
  const path = target.split(/[?#]/, 1)[0];
  const opening = OPENINGS.find((candidate) => path.startsWith(candidate));
  if (opening === undefined) return PERSONAL;
  // The one segment after the opening, whatever it holds; whether it is a
  // code is the shape pattern's to say.
  const segment = path.slice(opening.length).split("/", 1)[0];
  if (!ORGANIZATION_CODE_PATTERN.test(segment)) return PERSONAL;
  return { kind: "organization", code: segment };
}

/** `code`, or an error that does not repeat it: a code is not printed. */
function wellShaped(code: string): string {
  if (typeof code !== "string" || !ORGANIZATION_CODE_PATTERN.test(code)) {
    throw new Error("An organization address needs a well-shaped organization code.");
  }
  return code;
}

/**
 * The root of an organization's addresses, `<base>/o/<code>`: the issuer its
 * authorization server answers as, and what its other endpoints are appended
 * to. `baseUrl` is the gateway's configured base URL; an empty one gives the
 * path alone. Each builder throws on a code that is not well shaped.
 */
export function organizationBaseUrl(baseUrl: string, code: string): string {
  return `${baseUrl}${PREFIX}/${wellShaped(code)}`;
}

/** The organization's MCP endpoint, `<base>/o/<code>/mcp`. */
export function organizationMcpUrl(baseUrl: string, code: string): string {
  return `${organizationBaseUrl(baseUrl, code)}/mcp`;
}

/** The protected-resource metadata of the organization's MCP endpoint
 * (RFC 9728): the well-known name, then the endpoint's path. */
export function organizationProtectedResourceMetadataUrl(baseUrl: string, code: string): string {
  return `${baseUrl}${PROTECTED_RESOURCE}${organizationMcpUrl("", code)}`;
}

/** The metadata of the organization's authorization server (RFC 8414): the
 * well-known name, then the issuer's path. */
export function organizationAuthorizationServerMetadataUrl(baseUrl: string, code: string): string {
  return `${baseUrl}${AUTHORIZATION_SERVER}${organizationBaseUrl("", code)}`;
}
