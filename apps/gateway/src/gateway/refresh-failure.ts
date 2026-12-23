import { eq, sql } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { serviceConnections } from "@datatorag-mcp/db";
import { EVENTS } from "../lib/analytics";
import { getPosthog } from "../lib/posthog-server";
import { redactErrorMessage } from "./usage/redact";
import { identityProps, resolveUserEmail } from "./user-email";

/**
 * A provider's refusal to refresh a connection's token, as a recorded fact
 * (SCRUM-190). Until this, every failed refresh reached the caller as the same
 * `null`: a revoked grant, a wrong client secret, a 429 and a timeout read
 * alike, and the user was told the account was not connected.
 */
export type RefreshFailure = {
  kind: "permanent" | "transient";
  /** A short code, never the response body: invalid_grant, invalid_client,
   * unauthorized_client, http_429, http_5xx, network, timeout, unexpected. */
  reason: string;
  /** The shape of the provider's answer (`providerAnswer`), for the
   * `service_refresh_failed` event alone. Absent when the gateway had no
   * answer in hand. Never written to the row, and never part of anything a
   * user or a client sees. */
  answer?: ProviderAnswer;
};

/** What of a provider's answer to a refused refresh the analytics event may
 * carry: enough to see what the provider really sent, and no more. */
export type ProviderAnswer = {
  /** The HTTP status, or null when the request got no response. */
  status: number | null;
  /** What the provider called the refusal: the body's `error` (the OAuth
   * field, and Slack's), or its `code` (Notion's envelope) when it has no
   * `error` text. Null unless the value has a code's own shape. */
  error: string | null;
  /** The body's `error_description`, redacted and capped; `[too-long]` in
   * place of one too long to redact; null when the body has none. */
  description: string | null;
};

/** As much of a redacted description as the event keeps. */
const ANSWER_DESCRIPTION_MAX = 120;

/** The longest description the redactor is given. Its address pattern goes
 * back over a long run with no "@" once per character, so the time it takes
 * grows with the square of the length, and a description is as long as the
 * provider makes it. */
const DESCRIPTION_REDACT_MAX = 2000;

/** What the event carries in place of a description over that length, in the
 * style of the redactor's own markers. Nothing of the text is sent: a cut
 * would break a quoted span or an envelope the redactor replaces whole, and
 * the part kept would pass through it. */
const DESCRIPTION_TOO_LONG = "[too-long]";

/** An error code's own shape: lowercase letters and underscores, starting
 * with a letter, at most 40 characters, which is how OAuth, Slack, and Notion
 * write theirs. A provider or a proxy can put anything in the field, so a
 * value of any other shape is not a code and is not kept: one with a digit,
 * an uppercase letter, or any other character. A value that is all
 * lowercase letters, up to 40 of them, is kept whatever it spells. */
const ERROR_CODE_SHAPE = /^[a-z][a-z_]{0,39}$/;

/**
 * The reportable shape of a provider's answer: its status, what it called the
 * refusal, and its `error_description`. The code is kept whole or not at all
 * (`ERROR_CODE_SHAPE`), so an answer classed `unexpected` still shows what the
 * provider called it. The description goes through the redactor the analytics
 * error text uses and is cut short; the whole of it is redacted before the
 * cut, so the cut never leaves a piece of a token too short for the redactor
 * to know. One over `DESCRIPTION_REDACT_MAX` is not redacted and not sent:
 * the marker stands in for it. Nothing else in the body is read: not a token,
 * not the body itself. With no response (`status` null) `body` is what fetch
 * threw, and is not read at all.
 */
export function providerAnswer(status: number | null, body: unknown): ProviderAnswer {
  if (status === null) return { status, error: null, description: null };
  const answer = body as { error?: unknown; code?: unknown; error_description?: unknown } | null;
  const code = typeof answer?.error === "string" ? answer.error : answer?.code;
  const described = answer?.error_description;
  const redacted =
    typeof described !== "string"
      ? null
      : described.length > DESCRIPTION_REDACT_MAX
        ? DESCRIPTION_TOO_LONG
        : redactErrorMessage(described);
  return {
    status,
    error: typeof code === "string" && ERROR_CODE_SHAPE.test(code) ? code : null,
    description: redacted === null ? null : redacted.slice(0, ANSWER_DESCRIPTION_MAX),
  };
}

/** The OAuth `error` values that mean the grant itself is refused, matched
 * exactly. Any other value is stored as `unexpected`, never written through:
 * a provider can put anything there. */
const PERMANENT_ERRORS = new Set(["invalid_grant", "invalid_client", "unauthorized_client"]);

/**
 * Classify a refused refresh. `status` is the HTTP status, or null when the
 * request never got an answer, in which case `body` is what fetch threw. Only
 * the OAuth `error` field is read from a body; `error_description` and
 * everything else can echo request detail and are never part of the
 * classification, the row, or a log line.
 *
 * An unknown answer is transient on purpose: a connection is only ever called
 * dead on a reason known to mean re-consent, because sending a user through a
 * consent flow they did not need is worse than the silence this replaces.
 */
export function classifyRefreshFailure(status: number | null, body: unknown): RefreshFailure {
  if (status === null) {
    const name = (body as { name?: unknown } | null)?.name;
    return { kind: "transient", reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network" };
  }
  if (status === 429) return { kind: "transient", reason: "http_429" };
  if (status >= 500) return { kind: "transient", reason: "http_5xx" };
  const error = (body as { error?: unknown } | null)?.error;
  if (typeof error === "string" && PERMANENT_ERRORS.has(error)) {
    // invalid_grant is permanent only as a 400 or 401, which is how every
    // provider sends it; anything else carrying it is not understood.
    if (error !== "invalid_grant" || status === 400 || status === 401) {
      return { kind: "permanent", reason: error };
    }
  }
  return { kind: "transient", reason: "unexpected" };
}

/** The longest description read for a dead refresh token. A description is
 * as long as the provider makes it: the whole body is parsed and nothing
 * shortens this field before it is classified. One that says only that the
 * token is dead is under 50 characters, so a longer one is not read, and
 * the work below has the same ceiling whatever arrives. */
const DEAD_TOKEN_DESCRIPTION_MAX = 100;

/** A description about our client: the word `client`, in any case, with no
 * letter on either side of it, so `client_id` and `Client:` count. */
const NAMES_CLIENT = /(?:^|[^a-z])client(?:[^a-z]|$)/i;

/** The two ways a description says the refresh token is dead, each the whole
 * description from its first character to its last: the token and then what
 * it is ("refresh_token is invalid", "The refresh token has been revoked."),
 * or what it is and then the token ("Unknown or invalid refresh token.").
 * Either spelling of the token, any case, single spaces. Nothing may come
 * before or after, so a dead word elsewhere in a longer description, one
 * inside a longer word ("invalidated"), and one after "not" all fail, as
 * does the token named as a grant type: "Grant type 'refresh_token' not
 * allowed for the client." is about our client. */
const TOKEN_THEN_DEAD =
  /^(?:the )?refresh[_ ]token (?:(?:is|was|has|has been) )?(?:invalid|expired|unknown|revoked)(?: or (?:invalid|expired|unknown|revoked))?\.?$/i;
const DEAD_THEN_TOKEN =
  /^(?:(?:invalid|expired|unknown|revoked) or )?(?:invalid|expired|unknown|revoked) refresh[_ ]token\.?$/i;

/** Whether a description says the refresh token is dead, and nothing else.
 * Three rules, each on its own: it is short, it does not name our client,
 * and, with each run of spaces and tabs read as one space, it is one of the
 * two forms. */
function saysRefreshTokenIsDead(description: unknown): boolean {
  if (typeof description !== "string" || description.length > DEAD_TOKEN_DESCRIPTION_MAX) return false;
  if (NAMES_CLIENT.test(description)) return false;
  const spaced = description.replace(/[ \t]+/g, " ");
  return TOKEN_THEN_DEAD.test(spaced) || DEAD_THEN_TOKEN.test(spaced);
}

/**
 * Classify a refused Atlassian refresh. Atlassian answers a dead refresh token
 * in two ways the generic rule reads as something else, and both are a
 * permanent refusal of the user's grant:
 *
 * - HTTP 403 with `invalid_grant`, its documented answer. The generic rule
 *   takes `invalid_grant` only as a 400 or 401.
 * - `unauthorized_client`, on any 4xx but a 429, whose `error_description`
 *   says the refresh token is invalid, expired, unknown, or revoked, and
 *   says nothing else (`saysRefreshTokenIsDead`). The generic rule reads
 *   `unauthorized_client` as our own client being refused, which a
 *   reconnect cannot fix; this one a reconnect does fix.
 *
 * Both are stored as `invalid_grant`. The stored reason says what the refusal
 * was classed as, which is the one thing its readers act on, and a code of
 * Atlassian's own would be a new value for every one of them to learn. The
 * description is read for the match alone and is never the reason.
 * `unauthorized_client` with any other description, or none, and every other
 * answer are whatever `classifyRefreshFailure` says.
 */
export function classifyAtlassianRefusal(status: number | null, body: unknown): RefreshFailure {
  if (status !== null && status >= 400 && status < 500 && status !== 429) {
    const answer = body as { error?: unknown; error_description?: unknown } | null;
    const deadRefreshToken =
      (answer?.error === "invalid_grant" && status === 403) ||
      (answer?.error === "unauthorized_client" && saysRefreshTokenIsDead(answer.error_description));
    if (deadRefreshToken) return { kind: "permanent", reason: "invalid_grant" };
  }
  return classifyRefreshFailure(status, body);
}

/**
 * Classify a refused Notion refresh. Notion's guide shows a refusal in the
 * OAuth `error` field and its reference in its own envelope,
 * `{object, status, code, message}`, with the same value in `code`. So a body
 * with no `error` text is read by its `code`; the rule applied to the value
 * is `classifyRefreshFailure`'s, unchanged.
 */
export function classifyNotionRefusal(status: number | null, body: unknown): RefreshFailure {
  const answer = body as { error?: unknown; code?: unknown } | null;
  const inCodeAlone = status !== null && typeof answer?.error !== "string" && typeof answer?.code === "string";
  return classifyRefreshFailure(status, inCodeAlone ? { error: answer.code } : body);
}

/** Slack's `ok: false` codes that mean the grant itself is gone (SCRUM-454),
 * matched exactly. A spent or revoked refresh token is refused this way. */
const SLACK_PERMANENT_ERRORS = new Set(["invalid_grant", "invalid_refresh_token", "token_revoked"]);

/**
 * Classify a Slack refresh refused with `ok: false`. Slack answers HTTP 200
 * with an `error` code rather than an OAuth status, so `classifyRefreshFailure`
 * cannot read it; a 429 or a 5xx still goes there. Any code not known to mean
 * a dead grant is transient and stored as `unexpected`, never written
 * through.
 */
export function classifySlackRefusal(error: unknown): RefreshFailure {
  if (typeof error === "string" && SLACK_PERMANENT_ERRORS.has(error)) {
    return { kind: "permanent", reason: error };
  }
  return { kind: "transient", reason: "unexpected" };
}

/** The permanent refusals that name the user's own grant, from either
 * classifier. `invalid_client` and `unauthorized_client` are left out: they
 * name OUR client, so the user's connection is not what failed and a
 * reconnect cannot fix it. */
const GRANT_REFUSALS = new Set(["invalid_grant", "invalid_refresh_token", "token_revoked"]);

/** Whether the provider refused the user's grant itself, as against our
 * client or not answering at all. */
export function refusesGrant(failure: RefreshFailure): boolean {
  return failure.kind === "permanent" && GRANT_REFUSALS.has(failure.reason);
}

const GOOGLE_WORKSPACE = "google-workspace";

/**
 * Whether a connection needs reconnecting. Google sends `invalid_grant` only
 * for a grant that is revoked or expired, so one is enough there; anything
 * else takes two consecutive permanent failures, which costs one more failed
 * call and protects against a provider's own mistake.
 */
export function connectionDead(
  service: string,
  row: { lastRefreshError: string | null; refreshPermanentFailures: number }
): boolean {
  if (service === GOOGLE_WORKSPACE && row.lastRefreshError === "invalid_grant" && row.refreshPermanentFailures >= 1) {
    return true;
  }
  return row.refreshPermanentFailures >= 2;
}

/** The fields a successful refresh writes beside its tokens: the count resets
 * and the last error clears, so the reset rides the write a refresh already
 * makes. */
export function refreshSucceededFields(): {
  lastRefreshAt: Date;
  lastRefreshError: null;
  refreshPermanentFailures: number;
} {
  return { lastRefreshAt: new Date(), lastRefreshError: null, refreshPermanentFailures: 0 };
}

/** The same three cleared, for a reconnect: new tokens are a new grant. */
export function refreshClearedFields(): {
  lastRefreshAt: null;
  lastRefreshError: null;
  refreshPermanentFailures: number;
} {
  return { lastRefreshAt: null, lastRefreshError: null, refreshPermanentFailures: 0 };
}

/**
 * Record a failed refresh on its row and report whether the connection is now
 * dead. One UPDATE, no read first: a permanent failure adds one to the count,
 * a transient one leaves it alone, so "consecutive" counts permanent answers
 * rather than attempts. Never throws; a failed write reports not dead.
 */
export async function recordRefreshFailure(
  db: Database,
  conn: { id: string; userId: string },
  service: string,
  failure: RefreshFailure
): Promise<boolean> {
  let dead = false;
  let consecutive = 0;
  try {
    const [row] = await db
      .update(serviceConnections)
      .set({
        lastRefreshAt: new Date(),
        lastRefreshError: failure.reason,
        ...(failure.kind === "permanent"
          ? { refreshPermanentFailures: sql`${serviceConnections.refreshPermanentFailures} + 1` }
          : {}),
      })
      .where(eq(serviceConnections.id, conn.id))
      .returning({
        lastRefreshError: serviceConnections.lastRefreshError,
        refreshPermanentFailures: serviceConnections.refreshPermanentFailures,
      });
    if (row) {
      consecutive = row.refreshPermanentFailures;
      dead = connectionDead(service, row);
    }
  } catch (err) {
    console.warn(`[service-token] recording a ${service} refresh failure failed`, err);
  }
  void captureRefreshFailed(db, conn.userId, {
    service,
    reason: failure.reason,
    kind: failure.kind,
    consecutive_permanent: consecutive,
    reconnect_needed: dead,
    // Absent when the gateway had no answer in hand, so a null status always
    // means there was no response.
    ...(failure.answer
      ? {
          http_status: failure.answer.status,
          provider_error: failure.answer.error,
          error_description: failure.answer.description,
        }
      : {}),
  });
  return dead;
}

/** `service_refresh_failed`, with the acting user's identity like every
 * server event; never the account email, a token, or the provider's body. Of
 * the answer it carries only what `providerAnswer` kept: the status, an error
 * code in a code's shape, and the redacted, capped description. Never
 * throws. */
async function captureRefreshFailed(
  db: Database,
  userId: string,
  properties: Record<string, unknown>
): Promise<void> {
  try {
    const c = getPosthog();
    if (!c) return;
    const email = await resolveUserEmail(db, userId);
    c.capture({
      distinctId: userId,
      event: EVENTS.SERVICE_REFRESH_FAILED,
      properties: { ...properties, ...identityProps(email) },
    });
  } catch (err) {
    console.warn("[service-token] service_refresh_failed capture failed", err);
  }
}
