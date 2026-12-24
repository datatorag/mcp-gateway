/**
 * The OAuth funnel's own steps (SCRUM-518): what a client does between the
 * person pasting the URL and the first token, each step an event, so the
 * review reads one funnel per client: discovery (`mcp_discovery`), metadata
 * read, registered (`mcp_client_registered`) or refused, authorize started
 * (`mcp_oauth_started`) or refused, consent denied, connected.
 *
 * No content and no token in any of them. Every one carries `peer_hash`
 * and `discovery_id` from `discoveryKeys` (`auth-failure-context.ts`), the
 * same helper `mcp_discovery`, `mcp_auth_failed` and the events in
 * `discovery-join.ts` use, so one source joins across all of them; never a
 * second hash, never an IP. Before a user exists an event is under the
 * discovery id with no person profile. Once a user exists it is theirs, with
 * the identity props every server event carries.
 *
 * Never throws: analytics does not break an OAuth step, and nothing here is
 * awaited on a response.
 */
import type { Request, RequestHandler } from "express";
import { and, eq, ne } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { oauthAccessTokens, oauthClients } from "@datatorag-mcp/db";
import { getPosthog } from "../../lib/posthog-server";
import { EVENTS } from "../../lib/analytics";
import { discoveryKeys } from "../auth-failure-context";
import { requestClientIp } from "../client-ip";
import { MCP_ANONYMOUS_ID } from "../mcp-analytics";
import { cleanClientName, cleanUserAgent } from "../untrusted-text";
import { identityProps, resolveUserEmail } from "../user-email";
import { createRateLimiter } from "../usage/rate-limit";
import type { RedirectUriRefusal } from "./redirect-uri-rules";

/** The dashboard's own session token's client id. A token under any other
 * client id is an outside client: a registered MCP client. */
const DASHBOARD_CLIENT_ID = "web";

function warn(event: string, err: unknown): void {
  console.warn(`[oauth-funnel] ${event} capture failed`, err instanceof Error ? err.message : err);
}

/** An event before there is a user: under the discovery id, no person. */
function captureAnonymous(req: Request, salt: string, event: string, properties: Record<string, unknown>): void {
  try {
    const ph = getPosthog();
    if (!ph) return;
    const keys = discoveryKeys(req, salt);
    ph.capture({
      distinctId: keys.discovery_id ?? MCP_ANONYMOUS_ID,
      event,
      properties: {
        ...properties,
        user_agent: cleanUserAgent(req.headers["user-agent"]),
        ...keys,
        $process_person_profile: false,
      },
    });
  } catch (err) {
    warn(event, err);
  }
}

/** An event about a user: theirs, with their identity props. */
async function captureForUser(db: Database, userId: string, event: string, properties: Record<string, unknown>): Promise<void> {
  try {
    const ph = getPosthog();
    if (!ph) return;
    const email = await resolveUserEmail(db, userId);
    ph.capture({ distinctId: userId, event, properties: { ...properties, ...identityProps(email) } });
  } catch (err) {
    warn(event, err);
  }
}

async function registeredName(db: Database, clientId: string): Promise<string | null> {
  const [row] = await db
    .select({ clientName: oauthClients.clientName })
    .from(oauthClients)
    .where(eq(oauthClients.clientId, clientId))
    .limit(1);
  return cleanClientName(row?.clientName);
}

/* -------------------------------------------------------------------------- */
/* Metadata reads                                                              */
/* -------------------------------------------------------------------------- */

export type MetadataDocument = "protected_resource" | "authorization_server" | "openid_configuration";

const DOCUMENTS: ReadonlyArray<[string, MetadataDocument]> = [
  ["oauth-protected-resource", "protected_resource"],
  ["oauth-authorization-server", "authorization_server"],
  ["openid-configuration", "openid_configuration"],
];

/** Which OAuth metadata document a path asks for, in every form a client
 * tries: the bare well-known path, the path-suffixed form
 * (`/.well-known/oauth-protected-resource/mcp`, RFC 9728 and RFC 8414 for a
 * resource or issuer with a path), and the resource-prefixed OpenID form
 * (`/mcp/.well-known/openid-configuration`). Express matches routes without
 * case, so this does too. Null for anything else. */
export function metadataDocumentFor(path: string): MetadataDocument | null {
  const p = path.toLowerCase();
  for (const [name, document] of DOCUMENTS) {
    for (const prefix of [`/.well-known/${name}`, `/mcp/.well-known/${name}`]) {
      if (p === prefix || p.startsWith(`${prefix}/`)) return document;
    }
  }
  return null;
}

/** Which form of a document's path was asked for, without the caller's text:
 * `bare` (`/.well-known/<doc>`), `suffix_mcp` (`/.well-known/<doc>/mcp`, the
 * form for this server's resource), `suffix_other` (any other suffix), or
 * `mcp_prefix` (`/mcp/.well-known/<doc>`). Null when it is not a document. */
export type MetadataForm = "bare" | "suffix_mcp" | "suffix_other" | "mcp_prefix";

export function metadataFormFor(path: string): MetadataForm | null {
  const p = path.toLowerCase();
  for (const [name] of DOCUMENTS) {
    const bare = `/.well-known/${name}`;
    if (p === bare) return "bare";
    if (p === `${bare}/mcp` || p === `${bare}/mcp/`) return "suffix_mcp";
    if (p.startsWith(`${bare}/`)) return "suffix_other";
    const prefixed = `/mcp/.well-known/${name}`;
    if (p === prefixed || p.startsWith(`${prefixed}/`)) return "mcp_prefix";
  }
  return null;
}

/** Events per address per minute. A real client reads two to six documents
 * on one connect attempt, so ten keeps an attempt whole; past that, a prober
 * hammering the documents adds nothing the first ten did not say. */
export const METADATA_READ_EVENTS_PER_MINUTE = 10;

/**
 * Records each GET of a metadata document, served or not, and serves
 * nothing itself: mounted before the metadata routers, it only listens for
 * the response to finish. `found` is what the response said (a status below
 * 400), so a form we do not serve reads `found: false` from whatever 404s it,
 * and starts reading true the day one is served, with no change here.
 */
export function metadataReadRecorder(opts: { salt: string; clock?: () => number }): RequestHandler {
  const limiter = createRateLimiter({ limit: METADATA_READ_EVENTS_PER_MINUTE, windowMs: 60_000, clock: opts.clock });
  if (!opts.clock && typeof setInterval !== "undefined") {
    setInterval(() => limiter.sweep(), 5 * 60_000).unref?.();
  }
  return (req, res, next) => {
    if (req.method !== "GET") return next();
    const document = metadataDocumentFor(req.path);
    if (!document) return next();
    // Read now: a handler further on may rewrite the request's URL. Only
    // the form is kept, never the caller's own text after the document name.
    const form = metadataFormFor(req.path);
    const ip = requestClientIp(req);
    res.once("finish", () => {
      if (!limiter.check(ip).ok) return;
      captureAnonymous(req, opts.salt, EVENTS.MCP_METADATA_READ, {
        document,
        found: res.statusCode < 400,
        status: res.statusCode,
        form,
      });
    });
    next();
  };
}

/* -------------------------------------------------------------------------- */
/* Registration                                                                */
/* -------------------------------------------------------------------------- */

export type RegistrationRefusal = RedirectUriRefusal | "storage_failed";

/** `/oauth/register` turned a client away. The name is the client's own
 * claim, so it is cleaned and cut like every client name we record. */
export function trackRegistrationRefused(
  req: Request,
  salt: string,
  refusal: { reason: RegistrationRefusal; clientName: unknown }
): void {
  captureAnonymous(req, salt, EVENTS.MCP_CLIENT_REGISTRATION_REFUSED, {
    reason: refusal.reason,
    client_name: cleanClientName(refusal.clientName),
  });
}

/* -------------------------------------------------------------------------- */
/* Authorize, callback and consent refusals                                    */
/* -------------------------------------------------------------------------- */

/** `dashboard_sign_in` is our own site's sign-in, not a client's: a step of
 * its own, so a count of the clients' callback refusals leaves it out. */
export type OauthRefusalStep = "authorize" | "callback" | "consent" | "dashboard_sign_in";

export type OauthRefusalReason =
  // authorize
  | "unsupported_response_type"
  | "missing_parameters"
  | "unknown_client"
  | "redirect_uri_not_registered"
  // callback
  | "google_denied"
  | "google_error"
  | "missing_code_or_state"
  | "invalid_state"
  | "state_mismatch"
  | "google_token_exchange_failed"
  | "google_userinfo_failed"
  // consent
  | "cross_origin"
  | "consent_bad_request"
  | "consent_not_found"
  | "consent_expired"
  // dashboard sign-in
  | "google_email_unverified";

/** A 400 or 500 on the way to a code. The client is named only when it is
 * a registered one: an unknown `client_id` is whatever the caller typed. */
export function trackOauthRefused(
  req: Request,
  salt: string,
  refusal: {
    step: OauthRefusalStep;
    reason: OauthRefusalReason;
    clientId?: string | null;
    clientName?: string | null;
  }
): void {
  captureAnonymous(req, salt, EVENTS.MCP_OAUTH_REFUSED, {
    step: refusal.step,
    reason: refusal.reason,
    client_id: refusal.clientId ?? null,
    client_name: cleanClientName(refusal.clientName),
  });
}

/** The user pressed Deny on the consent page. Theirs; the client's name is
 * read from its registration, and the browser's join keys ride along like
 * every other step's. Fire-and-forget. */
export async function trackConsentDenied(
  db: Database,
  req: Request,
  salt: string,
  opts: { userId: string; clientId: string }
): Promise<void> {
  try {
    const clientName = await registeredName(db, opts.clientId);
    await captureForUser(db, opts.userId, EVENTS.MCP_CONSENT_DENIED, {
      client_id: opts.clientId,
      client_name: clientName,
      ...discoveryKeys(req, salt),
    });
  } catch (err) {
    warn(EVENTS.MCP_CONSENT_DENIED, err);
  }
}

/* -------------------------------------------------------------------------- */
/* Connected                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * A code exchanged for tokens: the client is connected. `first_outside_client`
 * is true when the user held no earlier access token, live or not, from any
 * client but the dashboard's own session. Called after the response is sent
 * and never awaited, so it cannot slow or fail the exchange. Carries the
 * exchanging request's join keys, which are the client process's own.
 */
export async function trackClientConnected(
  db: Database,
  req: Request,
  salt: string,
  opts: { userId: string; clientId: string; accessTokenId: string }
): Promise<void> {
  try {
    const [earlier, clientName] = await Promise.all([
      db
        .select({ id: oauthAccessTokens.id })
        .from(oauthAccessTokens)
        .where(
          and(
            eq(oauthAccessTokens.userId, opts.userId),
            ne(oauthAccessTokens.clientId, DASHBOARD_CLIENT_ID),
            ne(oauthAccessTokens.id, opts.accessTokenId)
          )
        )
        .limit(1),
      registeredName(db, opts.clientId),
    ]);
    await captureForUser(db, opts.userId, EVENTS.MCP_CLIENT_CONNECTED, {
      client_id: opts.clientId,
      client_name: clientName,
      first_outside_client: earlier.length === 0,
      ...discoveryKeys(req, salt),
    });
  } catch (err) {
    warn(EVENTS.MCP_CLIENT_CONNECTED, err);
  }
}
