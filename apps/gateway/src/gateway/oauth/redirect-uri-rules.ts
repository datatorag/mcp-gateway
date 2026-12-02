/**
 * What a client may register as a redirect URI (SCRUM-373).
 *
 * The authorization code is sent wherever the client registered, so the rule
 * sits at registration: an https URL with a host, or http on a loopback host
 * (a native client's local callback, any port). No fragment, no userinfo, and
 * nothing else, so a custom app scheme is refused. Existing registrations are
 * not re-validated; this applies to new ones.
 */

export const MAX_REDIRECT_URIS = 5;
export const MAX_REDIRECT_URI_LENGTH = 512;

/** `URL.hostname` keeps the brackets on an IPv6 literal. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A fixed code per refusal, for the `mcp_client_registration_refused`
 * event (SCRUM-518); the description is what the client is told. */
export type RedirectUriRefusal =
  | "redirect_uris_missing"
  | "too_many_redirect_uris"
  | "redirect_uri_not_string"
  | "redirect_uri_too_long"
  | "redirect_uri_unparseable"
  | "redirect_uri_fragment"
  | "redirect_uri_userinfo"
  | "redirect_uri_scheme";

export type RedirectUriCheck =
  | { ok: true; uris: string[] }
  | { ok: false; reason: RedirectUriRefusal; description: string };

type Refused = { reason: RedirectUriRefusal; description: string };

export function checkRedirectUris(value: unknown): RedirectUriCheck {
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, reason: "redirect_uris_missing", description: "redirect_uris must be a non-empty array" };
  }
  if (value.length > MAX_REDIRECT_URIS) {
    return {
      ok: false,
      reason: "too_many_redirect_uris",
      description: `redirect_uris may hold at most ${MAX_REDIRECT_URIS} URIs`,
    };
  }
  for (const uri of value) {
    const refusal = redirectUriRefusal(uri);
    if (refusal) return { ok: false, ...refusal };
  }
  return { ok: true, uris: value as string[] };
}

function redirectUriRefusal(uri: unknown): Refused | null {
  if (typeof uri !== "string") {
    return { reason: "redirect_uri_not_string", description: "every redirect URI must be a string" };
  }
  if (uri.length > MAX_REDIRECT_URI_LENGTH) {
    return {
      reason: "redirect_uri_too_long",
      description: `a redirect URI may be at most ${MAX_REDIRECT_URI_LENGTH} characters`,
    };
  }
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return { reason: "redirect_uri_unparseable", description: "a redirect URI does not parse as a URL" };
  }
  // `new URL` drops an empty "#", so the raw string is checked too.
  if (url.hash !== "" || uri.includes("#")) {
    return { reason: "redirect_uri_fragment", description: "a redirect URI may not have a fragment" };
  }
  if (url.username !== "" || url.password !== "") {
    return { reason: "redirect_uri_userinfo", description: "a redirect URI may not carry a user name or password" };
  }
  if (url.protocol === "https:" && url.hostname !== "") return null;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) return null;
  return {
    reason: "redirect_uri_scheme",
    description: "a redirect URI must be https, or http on localhost, 127.0.0.1 or [::1]",
  };
}
