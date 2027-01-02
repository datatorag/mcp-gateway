import { and, eq, isNull } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { users } from "@datatorag-mcp/db";
import { EVENTS, type ProviderId } from "../lib/analytics";
import {
  acquisitionProps,
  acquisitionSetOnce,
  sessionProps,
  type Attribution,
} from "../lib/attribution";
import { getPosthog, shutdownPosthog } from "../lib/posthog-server";
import { sendSlack } from "../lib/slack";
import { writeUsageEvent } from "./usage/write";
import { redactErrorMessage } from "./usage/redact";
import { classifyOutcome, failureReasonOf, type ClassifyInput } from "./usage/classify";
import { countToolCall, periodStatus } from "./usage/period";
import { scopeDelta } from "./scope-grant";
import {
  resolveUserIdentity,
  resolveUserEmail,
  markUserActivated,
  identityProps,
} from "./user-email";

export { shutdownPosthog };

export async function trackToolCall(
  db: Database,
  props: {
    userId: string;
    toolName: string;
    connectorType: string | null;
    accountEmail: string | undefined;
    latencyMs: number;
    responseSizeBytes: number | null;
    errorMessage: string | null;
    outcome: ClassifyInput;
    /** The agent run this call belongs to, when it belongs to one. Null for
     * gateway traffic, which has no run. Carrying it is what lets one join
     * answer both how many tools a run used and what that run cost, which are
     * otherwise in two event streams with nothing in common. */
    runId?: string | null;
    /** The test run this call belongs to (SCRUM-303), when one does. The
     * runner calls the tool layer in process as the triggering admin, with
     * no credential of its own, so nothing else on the event distinguishes
     * its traffic from that admin's own. This property plus the client name
     * is the whole mechanism for excluding or isolating a run in analytics,
     * and it is what joins a usage event back to its result row. */
    testRunId?: string | null;
    /** Client identity (SCRUM-189): provenance as PROPERTIES of the one
     * event, never a second event or a second count. clientId is the OAuth
     * client id the session authenticated with — ours and stable, but it
     * identifies a REGISTRATION (dynamic registration mints a fresh id per
     * register call). clientName is self-reported at the MCP initialize
     * handshake and drifts across versions. Both, because each answers a
     * question the other cannot. Rows from before these existed have neither;
     * that cliff is a missing join key, not a drop in usage. */
    clientId?: string | null;
    clientName?: string | null;
    /** gws_run only (SCRUM-227): which raw API call it was, as the service
     * and method names, never the arguments. Null for every other tool. */
    service?: string | null;
    method?: string | null;
    /** For gws_run only (SCRUM-419): the API resource path, a name like the
     * two above. Null for every other tool. */
    resource?: string | null;
    /** For gws_run only (SCRUM-419): the comma-joined names of the params
     * and body keys passed, never their values. Null for every other tool. */
    paramNames?: string | null;
    /** Every tool (SCRUM-520): the comma-joined names of the call's
     * top-level arguments as the caller sent them, `account` included, never
     * a value (`usage/argument-names.ts`). Null when it passed none. */
    argumentNames?: string | null;
  }
): Promise<void> {
  // Metering + analytics run fire-and-forget off the tool-response path (see the
  // call sites in mcp-server.ts) so the identity lookup and sinks never add
  // latency to the tool call. Because it's not awaited, this must never reject —
  // a floating rejection would surface as an unhandled rejection. Everything is
  // best-effort: on any failure we log and move on.
  try {
    const { status, meter } = classifyOutcome(props.outcome);
    // One message, two sinks, opposite rules (SCRUM-200). PostHog is a
    // third-party processor: an error can quote the text a tool choked on, and
    // that must not leave our systems, so the capture below gets the scrubbed
    // value. Our own usage_events row is user-scoped and shown back only to
    // the person whose call it was, who already received the whole error live
    // from the tool response. Censoring their own copy made failed calls
    // undiagnosable, so writeUsageEvent keeps the tool's words: prose, emails
    // and ids stay, and only credential-shaped strings become [redacted-key]
    // before the size cap (capStoredErrorMessage in usage/write.ts). Never
    // route props.errorMessage to capture(); the scrubbed value is the only
    // one that may leave.
    const redactedErrorMessage = redactErrorMessage(props.errorMessage);
    const c = getPosthog();
    const identity = await resolveUserIdentity(db, props.userId);
    const userEmail = identity?.email ?? null;
    if (c) {
      c.capture({
        distinctId: props.userId,
        event: EVENTS.TOOL_CALL,
        properties: {
          tool_name: props.toolName,
          connector_type: props.connectorType,
          account_email: props.accountEmail ?? null,
          status,
          latency_ms: props.latencyMs,
          response_size_bytes: props.responseSizeBytes,
          error_message: redactedErrorMessage,
          metered: meter,
          surface: props.outcome.source,
          run_id: props.runId ?? null,
          test_run_id: props.testRunId ?? null,
          client_id: props.clientId ?? null,
          client_name: props.clientName ?? null,
          service: props.service ?? null,
          method: props.method ?? null,
          resource: props.resource ?? null,
          param_names: props.paramNames ?? null,
          argument_names: props.argumentNames ?? null,
          // Why a connector fault happened, a fixed code from a closed list
          // (`FAILURE_REASONS`), never provider text; null otherwise. Not on
          // the usage row: these failures are unmetered, so none is written.
          failure_reason: failureReasonOf(props.outcome.failure),
          ...identityProps(userEmail),
        },
      });
    }

    // Activation milestone: a real (non-builtin) tool call succeeded on the
    // user's own data, on EITHER surface.
    //
    // THE SURFACE GATE WAS WIDENED DELIBERATELY (SCRUM-78). It used to count
    // only `mcp`, on the reading that activation meant "the user's own MCP
    // client can reach us" — and under that reading the metric was
    // structurally blind to the funnel the product actually has: the agent is
    // the front door, a user whose agent reads their own mailbox has plainly
    // gotten value from their own data, and the inline-connect flow built to
    // produce exactly that outcome could never have moved the number it is
    // measured by. Widening also fixes what keys off the flag: the
    // no-activation follow-up email must not nag a user whose agent already
    // did real work for them. The event carries `surface`, so the narrower
    // "own MCP client connected" cohort remains a filter away.
    //
    // Skipped once the cache knows the user is activated, so the per-call
    // claim UPDATE runs at most once per user per process.
    //
    // Built-ins stay excluded (SCRUM-66): an `echo` proves the client can
    // reach us, not that the user got value from a real tool. Introspection
    // tools never reach this function at all, so an agent turn that merely
    // offered a connect control cannot claim activation either — only a real
    // plugin tool call can.
    if (
      status === "success" &&
      !props.outcome.builtin &&
      !identity?.activated
    ) {
      await trackFirstToolCall(
        db,
        props.userId,
        props.toolName,
        props.connectorType,
        props.outcome.source,
        userEmail
      );
    }

    if (!meter) return;

    // The allowance counter, incremented for every metered call whatever
    // surface it came through. Unguarded: the call already happened, so the
    // only thing refusing to count could achieve is losing the count. Whether
    // the NEXT one is allowed is decided before dispatch.
    // Concurrent, not sequential: the counter is an UPDATE on `users` and the
    // event is an INSERT into `usage_events`, with no data dependency either
    // way and independent failure handling. Awaiting them in series doubled
    // the time this held a connection on the tail of every metered call, and
    // this path now runs for the agent surface too.
    await Promise.all([
      countToolCall(db, props.userId).catch((err) =>
        console.warn(`[usage] counter increment failed for user=${props.userId}`, err)
      ),
      writeUsageEvent(db, {
        userId: props.userId,
        toolName: props.toolName,
        connector: props.connectorType,
        accountEmail: props.accountEmail ?? null,
        status,
        latencyMs: props.latencyMs,
        responseSizeBytes: props.responseSizeBytes,
        errorMessage: props.errorMessage,
        service: props.service ?? null,
        method: props.method ?? null,
        resource: props.resource ?? null,
        paramNames: props.paramNames ?? null,
        argumentNames: props.argumentNames ?? null,
        client: props.clientName ?? null,
      }).then((result) => {
        if (!result.ok) {
          console.warn(
            `[usage] write failed (${result.reason}) for user=${props.userId} tool=${props.toolName}`
          );
        }
      }),
    ]);
  } catch (err) {
    console.warn(
      `[track] tool_call tracking failed for user=${props.userId} tool=${props.toolName}`,
      err
    );
  }
}

/**
 * Claim the user's first-successful-tool-call milestone. The UPDATE ... WHERE
 * first_tool_call_at IS NULL is the idempotency guard: exactly one call ever
 * gets a row back, so the first_tool_call event fires once per user even
 * under concurrent tool calls. Never throws — the milestone must not break
 * the tool-call path.
 */
async function trackFirstToolCall(
  db: Database,
  userId: string,
  toolName: string,
  connectorType: string | null,
  surface: string,
  userEmail: string | null
): Promise<void> {
  try {
    const claimed = await db
      .update(users)
      .set({ firstToolCallAt: new Date() })
      .where(and(eq(users.id, userId), isNull(users.firstToolCallAt)))
      .returning({ id: users.id });
    // The claim ran, so first_tool_call_at is now non-null either way.
    markUserActivated(userId);
    if (claimed.length === 0) return;
    const c = getPosthog();
    if (!c) return;
    c.capture({
      distinctId: userId,
      event: EVENTS.FIRST_TOOL_CALL,
      properties: {
        tool_name: toolName,
        connector_type: connectorType,
        // Which surface activated this user (SCRUM-78 widened the claim to
        // both), so the old "own MCP client" cohort stays one filter away.
        surface,
        ...identityProps(userEmail),
      },
    });
  } catch (err) {
    console.warn(
      `[track] first_tool_call milestone failed for user=${userId}`,
      err
    );
  }
}

// The #leads Slack post for signups lives in signup-alert.ts (notifySignup),
// which adds lead-match + attribution and skips internal accounts — this
// function is PostHog-only (SCRUM-26 moved the Slack line out).
/**
 * `attribution` is the browser snapshot handed to the signup redirect. It is
 * what makes this event attributable at all: a server-side capture carries no
 * session id of its own, so without it the signup cannot be joined to the
 * browsing session — and therefore to the channel — that produced it.
 */
/** SCRUM-223: the campaign funnel's slug, as an added property on the login
 * and connect events. The value is parsed from the SAME validated `next`
 * path the redirect redeems, so an event can never claim a skill the
 * redirect did not carry. Null when the login or connect was not on a skill's
 * behalf. */
export type SkillContext = { skill?: string | null; entry?: "agent" | "connect" };

/** Which door a signup came in by (SCRUM-89), and for an MCP client the name
 * it registered with. */
export type SignupSource = { entry: "dashboard" | "mcp_client"; clientName?: string | null };

export function trackSignup(
  userId: string,
  email: string,
  name: string | null,
  attribution?: Attribution | null,
  context?: SkillContext,
  source?: SignupSource
): void {
  const c = getPosthog();
  if (!c) return;
  c.identify({
    distinctId: userId,
    properties: { email, name: name ?? undefined, ...acquisitionProps(attribution) },
  });
  c.capture({
    distinctId: userId,
    event: EVENTS.USER_SIGNED_UP,
    properties: {
      email,
      ...identityProps(email),
      ...sessionProps(attribution),
      ...acquisitionProps(attribution),
      ...acquisitionSetOnce(attribution),
      skill: context?.skill ?? null,
      signup_entry: source?.entry ?? null,
      client_name: source?.clientName ?? null,
    },
  });
}

export function trackLogin(
  userId: string,
  email: string,
  attribution?: Attribution | null,
  context?: SkillContext
): void {
  const c = getPosthog();
  if (!c) return;
  c.capture({
    distinctId: userId,
    event: EVENTS.USER_LOGGED_IN,
    properties: {
      ...identityProps(email),
      ...sessionProps(attribution),
      skill: context?.skill ?? null,
    },
  });
}

/**
 * One server-side event for a user, with the same identity fields as every
 * other capture. Never throws: a capture failure must not break the response
 * it rides on (a streaming chat reply, a disconnect). Properties may be a
 * function, so that building them is inside the same boundary. Used by the
 * agent chat lifecycle below and by account_disconnected.
 *
 * The agent chat events sit alongside `trackToolCall` rather than replacing it. The agent's
 * TOOL CALLS go through that, as `tool_call` with `surface: "agent"`, because
 * they are the same measurement as gateway traffic and now meter the same way.
 * What is left here is the surface's own lifecycle, which has no gateway
 * equivalent.
 */
async function captureForUser(
  db: Database,
  userId: string,
  event: string,
  properties: Record<string, unknown> | (() => Record<string, unknown>) = {}
): Promise<void> {
  try {
    const c = getPosthog();
    if (!c) return;
    const props = typeof properties === "function" ? properties() : properties;
    const identity = await resolveUserIdentity(db, userId);
    c.capture({
      distinctId: userId,
      event,
      properties: { ...props, ...identityProps(identity?.email ?? null) },
    });
  } catch (err) {
    // The message only: an error from a query or the client can carry the
    // values it was given, an address among them.
    console.warn(`[track] ${event} failed for user=${userId}: ${err instanceof Error ? err.message : "unknown error"}`);
  }
}

/** SCRUM-420: a download link was used. Not a tool call and not metered:
 * the call that made the link was, once. Outcome and size only. */
export async function trackFileDownload(
  db: Database,
  props: { userId: string; bytes: number; complete: boolean }
): Promise<void> {
  return captureForUser(db, props.userId, EVENTS.FILE_DOWNLOADED, {
    bytes: props.bytes,
    complete: props.complete,
  });
}

/** SCRUM-224: the catalogue over MCP. A search, and a skill handed to a
 * client session by prompt or by tool, attributed by slug the same way a
 * dashboard run is. Intent events; activation is unchanged. */
export async function trackSkillSearched(
  db: Database,
  userId: string,
  props: {
    /** Search text is user content and never reaches analytics (the same
     * rule that keeps tool arguments off `tool_call`): its length only. */
    queryLength: number;
    results: number;
    topResult: "published" | "user" | null;
    surface: "mcp" | "agent";
  }
): Promise<void> {
  return captureForUser(db, userId, EVENTS.SKILL_SEARCHED, {
    query_length: props.queryLength,
    results: props.results,
    top_result: props.topResult,
    surface: props.surface,
  });
}

export async function trackSkillApplied(
  db: Database,
  userId: string,
  props: { skill: string; via: "prompt" | "tool"; surface: "mcp" | "agent"; runnable: boolean }
): Promise<void> {
  return captureForUser(db, userId, EVENTS.SKILL_APPLIED, {
    skill: props.skill,
    via: props.via,
    surface: props.surface,
    runnable: props.runnable,
    trigger: "manual",
  });
}

export async function trackPlaygroundMessage(
  db: Database,
  userId: string
): Promise<void> {
  return captureForUser(db, userId, EVENTS.PLAYGROUND_MESSAGE_SENT);
}

/** One agent turn, emitted where the run id is minted.
 *
 * SERVER-SIDE, which is a move rather than a rename. The client-side event
 * this replaces fired only from one set of buttons, so ordinary turns and the
 * in-thread suggestions were invisible and the run count was an undercount of
 * unknown size. Here it fires for every turn, and it is the only place that
 * can attach the run id the tool calls and the token events also carry. */
export async function trackAgentRun(
  db: Database,
  userId: string,
  props: {
    runId: string;
    runsUsed: number;
    /** SCRUM-223: the published skill this run executes, when it is a skill
     * run, validated against the catalogue by the caller. Null for an
     * ordinary turn, so a skill run and a plain turn split in every insight
     * without a second event. `trigger` says who started it (SCRUM-225). */
    skill?: string | null;
    trigger?: "manual" | "scheduled";
    /** SCRUM-96: the first run of a thread the connect landing opened. */
    afterConnectLanding?: boolean;
  }
): Promise<void> {
  // Activation for the agent surface, claimed the same idempotent way as the
  // gateway's: UPDATE ... WHERE the column IS NULL, so exactly one concurrent
  // run ever gets a row back and the milestone fires once per user.
  //
  // A SEPARATE MARKER FROM first_tool_call_at, deliberately. That one means "a
  // real MCP client called through the gateway" and the no-activation email and
  // the digest both key off that meaning; widening it here would change what
  // those already report without touching their code.
  void claimFirstAgentRun(db, userId);
  return captureForUser(db, userId, EVENTS.AGENT_RUN, {
    run_id: props.runId,
    runs_used: props.runsUsed,
    skill: props.skill ?? null,
    ...(props.trigger ? { trigger: props.trigger } : {}),
    ...(props.afterConnectLanding ? { after_connect_landing: true } : {}),
  });
}

/** Claim the user's first-agent-run milestone. Never throws: a milestone must
 * not be able to break the turn it is observing. */
async function claimFirstAgentRun(db: Database, userId: string): Promise<void> {
  try {
    const claimed = await db
      .update(users)
      .set({ firstAgentRunAt: new Date() })
      .where(and(eq(users.id, userId), isNull(users.firstAgentRunAt)))
      .returning({ id: users.id });
    if (claimed.length === 0) return;
    const c = getPosthog();
    if (!c) return;
    c.capture({
      distinctId: userId,
      event: EVENTS.FIRST_AGENT_RUN,
      properties: { ...identityProps(await resolveUserEmail(db, userId)) },
    });
  } catch (err) {
    console.warn(`[track] first_agent_run milestone failed for user=${userId}`, err);
  }
}

export async function trackPlaygroundCapHit(
  db: Database,
  userId: string
): Promise<void> {
  return captureForUser(db, userId, EVENTS.PLAYGROUND_CAP_HIT);
}

/** The in-thread connect ask reached its decision point (SCRUM-112). Fired
 * from `request_connection`'s execute, once per ask, whichever branch ran —
 * see the event's doc in `lib/analytics.ts` for why this is server-side and
 * what each `outcome` means.
 *
 * The first-run derivation lives HERE, behind this function's never-throw
 * contract, so the tool's branches stay a single fire-and-forget call and a
 * telemetry read can never break the ask it is observing. `first_agent_run`
 * means the account's first run EVER: the run claim has already stamped
 * `firstAgentRunAt` by the time any tool executes, so on the true first turn
 * that stamp is fresh and this period's run count is 1; a later period's
 * first run has count 1 but an old stamp, and both facts travel so the
 * derivation can be re-checked from the raw event. */
export async function trackConnectCardShown(
  db: Database,
  userId: string,
  props: {
    service: string;
    /** `reconsent_shown` (SCRUM-136, additive): the card was placed for a
     * connected-but-short grant — a reconnect ask, not a first connect. */
    outcome: "shown" | "already_connected" | "no_writer" | "reconsent_shown";
  }
): Promise<void> {
  try {
    const status = await periodStatus(db, userId);
    const [row] = await db
      .select({ firstAgentRunAt: users.firstAgentRunAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const runs = status?.agentRuns ?? 0;
    const periodStart = status?.periodStart
      ? new Date(status.periodStart)
      : null;
    const firstAt = row?.firstAgentRunAt ?? null;
    const firstAgentRun =
      runs <= 1 &&
      firstAt !== null &&
      (periodStart === null || firstAt >= periodStart);
    return captureForUser(db, userId, EVENTS.CONNECT_CARD_SHOWN, {
      service: props.service,
      outcome: props.outcome,
      first_agent_run: firstAgentRun,
      agent_runs_this_period: runs,
    });
  } catch (err) {
    console.warn(`[track] connect_card_shown failed for user=${userId}`, err);
  }
}

/** A run stopped at the per-run token ceiling (SCRUM-84). Separate from
 * `playground_cap_hit`, which is the RUN allowance refusing a new run; this
 * is one run's SIZE bound stopping its next step. Summing them as one series
 * would blur two different product walls. */
/** The run's ceiling, soft or hard (SCRUM-251). `soft` means the run crossed
 * the closing line between two steps and its next step carries the closing
 * instruction; `hard` means the ceiling refused the next call. Both carry the
 * weighted total before and after the step that crossed, so the event says
 * how far past the line one step went. */
export interface RunCeilingHit {
  reason: "soft" | "hard";
  run_id: string;
  skill: string | null;
  pre_step_weighted: number;
  post_step_weighted: number;
}

export async function trackPlaygroundRunCeilingHit(
  db: Database,
  userId: string,
  hit: RunCeilingHit
): Promise<void> {
  return captureForUser(db, userId, EVENTS.PLAYGROUND_RUN_CEILING_HIT, { ...hit });
}

/** How a run ended (SCRUM-255), once per run. `reason` names the ending;
 * `viewer_left` is a separate fact, since a dropped connection no longer
 * ends a run. The two totals are the weighted count before and after the
 * last step; `thinking_tokens` is the run's reasoning total. */
export interface RunEnded {
  reason: "completed" | "soft_ceiling" | "hard_ceiling" | "step_budget" | "stopped_by_user" | "failed";
  run_id: string;
  skill: string | null;
  viewer_left: boolean;
  steps: number;
  pre_step_weighted: number;
  post_step_weighted: number;
  thinking_tokens: number;
}

export async function trackPlaygroundRunEnded(
  db: Database,
  userId: string,
  ended: RunEnded
): Promise<void> {
  return captureForUser(db, userId, EVENTS.PLAYGROUND_RUN_ENDED, { ...ended });
}

/** Write-confirmation gate: "shown" when a turn pauses for approval,
 * "approved"/"denied" on the user's decision. `writeCount` = pending writes. */
export async function trackPlaygroundConfirm(
  db: Database,
  userId: string,
  kind: "shown" | "approved" | "denied",
  writeCount: number
): Promise<void> {
  return captureForUser(db, userId, EVENTS.PLAYGROUND_CONFIRM, {
    kind,
    write_count: writeCount,
  });
}

/** Which rule refused a call that asks for approval.
 * - `not_approved`: the request holds no approval for the call. None was
 *   given for it, the user declined it, or the approval names no run or no
 *   user for it.
 * - `already_dispatched`: the request approves the call, and the call was
 *   dispatched before. A call that asks for approval is dispatched at most
 *   once. */
export type CallRefusalReason = "not_approved" | "already_dispatched";

/** The agent's tools refused a call that asks for approval. Under the
 * user's id so it joins their other events; the tool's listed name, the
 * rule that refused the call (`reason`), and nothing of the call. Reads
 * nothing, so it adds no query to the tool call it is sent from. Never
 * throws. */
export async function trackUnapprovedCall(userId: string, tool: string, reason: CallRefusalReason): Promise<void> {
  try {
    getPosthog()?.capture({
      distinctId: userId,
      event: EVENTS.PLAYGROUND_CALL_UNAPPROVED,
      properties: { tool, reason },
    });
  } catch (err) {
    console.warn(`[track] ${EVENTS.PLAYGROUND_CALL_UNAPPROVED} failed:`, err instanceof Error ? err.message : err);
  }
}

/** On a leg that is not a skill run's, the agent's tools held back a step a
 * skill run never takes: nothing on record says the run being resumed is an
 * ordinary conversation. Under the user's id so it joins their other events;
 * the tool's listed name, and nothing of the call. Reads nothing, so it adds
 * no query to the tool call it is sent from. Never throws. */
export async function trackPlaygroundCallHeld(userId: string, tool: string): Promise<void> {
  try {
    getPosthog()?.capture({
      distinctId: userId,
      event: EVENTS.PLAYGROUND_CALL_HELD,
      properties: { tool },
    });
  } catch (err) {
    console.warn(`[track] ${EVENTS.PLAYGROUND_CALL_HELD} failed:`, err instanceof Error ? err.message : err);
  }
}

/**
 * Playground thumbs up/down feedback — PostHog capture for analytics plus a
 * Slack ping to #feedback so a human sees it right away. The Slack post is
 * fire-and-forget (never awaited) so a slow/unreachable Slack API never
 * delays the response; the PostHog capture is best-effort and never throws.
 */
export async function trackPlaygroundFeedback(
  db: Database,
  userId: string,
  rating: "up" | "down",
  comment?: string,
  prompt?: string
): Promise<void> {
  const identity = await resolveUserIdentity(db, userId);
  const email = identity?.email ?? null;

  try {
    const c = getPosthog();
    if (c) {
      c.capture({
        distinctId: userId,
        event: EVENTS.PLAYGROUND_FEEDBACK,
        // BEHAVIOUR AND AUTHORED-FOR-US CONTENT ONLY (SCRUM-125). The user's
        // own PROMPT is deliberately NOT here: they consented to rate a
        // response, not to export their question — often about their own
        // mailbox — to a third-party processor with their identity attached.
        // `comment` stays because it is written FOR us, a different consent
        // case. The property set is pinned CLOSED by strict equality in
        // track.feedback.test.ts, so content cannot quietly rejoin the payload.
        properties: {
          rating,
          comment: comment ?? null,
          ...identityProps(email),
        },
      });
    }
  } catch (err) {
    console.warn(`[track] playground_feedback capture failed for user=${userId}`, err);
  }

  const emoji = rating === "up" ? "👍" : "👎";
  const commentText = comment && comment.length > 0 ? comment : "(no comment)";
  const promptSuffix = prompt ? ` — prompt: ${prompt.slice(0, 200)}` : "";
  void sendSlack("feedback", {
    text: `${emoji} Playground feedback from ${email ?? "unknown"}: ${commentText}${promptSuffix}`,
  });
}

/** SCRUM-149: a connect callback whose consent granted ZERO services was
 * refused — nothing written, nothing connected. Its own event rather than an
 * `account_connected` variant, so the funnel count keeps meaning a
 * connection exists; a refusal invisible to instrumentation would be a
 * one-sided measurement of exactly the drop-off this gate is about. */
export async function trackConnectRefused(
  db: Database,
  userId: string,
  provider: ProviderId,
  attribution?: Attribution | null
): Promise<void> {
  const c = getPosthog();
  if (!c) return;
  const email = await resolveUserEmail(db, userId);
  c.capture({
    distinctId: userId,
    event: EVENTS.CONNECT_REFUSED,
    properties: {
      provider,
      reason: "no_services_granted",
      ...identityProps(email),
      ...sessionProps(attribution),
    },
  });
}

export async function trackOAuthCompleted(
  db: Database,
  userId: string,
  provider: ProviderId,
  accountEmail: string,
  attribution?: Attribution | null,
  /** SCRUM-136: what the consent screen actually granted. ADDITIVE properties
   * on an era event — the event still fires on a partial grant so the funnel
   * count keeps its meaning; `grant_complete` carries the split. Optional so
   * providers without per-scope consent (Atlassian) stamp complete. */
  grant?: { complete: boolean; missing: Array<{ displayName: string }> },
  context?: SkillContext
): Promise<void> {
  const c = getPosthog();
  if (!c) return;
  const email = await resolveUserEmail(db, userId);
  c.capture({
    distinctId: userId,
    event: EVENTS.ACCOUNT_CONNECTED,
    properties: {
      provider,
      account_email: accountEmail,
      grant_complete: grant?.complete ?? true,
      missing_scopes: grant?.missing.map((m) => m.displayName) ?? [],
      ...identityProps(email),
      ...sessionProps(attribution),
      skill: context?.skill ?? null,
      // SCRUM-96: which half of activation this connect belongs to. "agent"
      // when the connect carried a return path into the agent (SCRUM-78's
      // in-thread connect), "connect" otherwise (a connect that started on
      // its own and now lands in the agent).
      entry: context?.entry ?? "connect",
    },
  });
}

/** What removed a connection (SCRUM-500): a dashboard account's disconnect
 * button, the agent's disconnect tool, or the dashboard's service-wide
 * disconnect. */
export type DisconnectTrigger = "dashboard_button" | "agent_tool" | "service_wide";

/** One removed connection, as the disconnect read it before deleting. */
export interface DisconnectedConnection {
  provider: string;
  /** Null for a legacy connection with no connected_accounts row. */
  accountEmail: string | null;
  /** The stored grant, read by `scopeDelta` the way the connect callback
   * reads the token exchange's, so `grant_complete` means the same thing on
   * both events. */
  scopes: string | null;
  connectedAt: Date | null;
  /** A metered call on this account's address since it was connected; see
   * `reportDisconnected` for what that cannot tell apart. */
  toolCallsMade: boolean;
  revokeSkippedShared: boolean;
  /** An Atlassian disconnect only: what became of its one revoke request,
   * a status code or a fixed word (`AtlassianRevokeOutcome`). Absent for
   * every other provider, whose event is unchanged. */
  atlassianRevokeOutcome?: string;
}

/** SCRUM-500: a connection was removed, after its rows are gone. The
 * counterpart of `account_connected`, with the same identity fields and
 * nothing more. Never throws: analytics must not stand between a user and
 * their disconnect. */
export async function trackAccountDisconnected(
  db: Database,
  userId: string,
  trigger: DisconnectTrigger,
  conn: DisconnectedConnection
): Promise<void> {
  return captureForUser(db, userId, EVENTS.ACCOUNT_DISCONNECTED, () => {
    const grant = scopeDelta(conn.provider, conn.scopes);
    return {
      provider: conn.provider,
      account_email: conn.accountEmail,
      trigger,
      grant_complete: grant.complete,
      missing_scopes: grant.missing.map((m) => m.displayName),
      connected_for_seconds:
        conn.connectedAt === null ? null : Math.max(0, Math.round((Date.now() - conn.connectedAt.getTime()) / 1000)),
      tool_calls_made: conn.toolCallsMade,
      revoke_skipped_shared: conn.revokeSkippedShared,
      ...(conn.atlassianRevokeOutcome !== undefined ? { atlassian_revoke_outcome: conn.atlassianRevokeOutcome } : {}),
    };
  });
}

/** A user removed an app they approved (the Connections page). The client
 * id only: the registration's id, never the name the app gave. Never throws. */
export async function trackApprovedAppRemoved(db: Database, userId: string, clientId: string): Promise<void> {
  return captureForUser(db, userId, EVENTS.APPROVED_APP_REMOVED, { client_id: clientId });
}

/** The connect found the account already held by another DataToRAG user
 * (SCRUM-363), and what the user did about it: `shown` when the warning
 * page rendered, then `signed_in_other` or `connected_anyway` from its
 * buttons. Never the other user's identity or any email. */
export async function trackConnectDuplicate(
  db: Database,
  userId: string,
  service: string,
  resolution: "shown" | "signed_in_other" | "connected_anyway"
): Promise<void> {
  const c = getPosthog();
  if (!c) return;
  const email = await resolveUserEmail(db, userId);
  c.capture({
    distinctId: userId,
    event: EVENTS.ACCOUNT_CONNECT_DUPLICATE,
    properties: { service, resolution, ...identityProps(email) },
  });
}

/** SCRUM-466: the two connect-from-chat events, under the user's id so
 * they join the funnel, and with no email: activation by path is read from
 * these. Never throws. */
export async function trackConnectLinkEvent(
  userId: string,
  event: typeof EVENTS.CONNECT_LINK_ISSUED | typeof EVENTS.CONNECT_COMPLETED,
  props: { provider: string; path: "tool_result" | "elicitation" | "website"; clientName: string | null }
): Promise<void> {
  try {
    getPosthog()?.capture({
      distinctId: userId,
      event,
      properties: { provider: props.provider, path: props.path, client_name: props.clientName },
    });
  } catch (err) {
    console.warn(`[track] ${event} failed:`, err instanceof Error ? err.message : err);
  }
}

/** "Ask me first": a call waits for the user. The tool's listed name, and
 * nothing of the call. Never throws. */
export async function trackCallHeldForUser(userId: string, props: { tool: string }): Promise<void> {
  captureHeldCall(userId, EVENTS.CALL_HELD_FOR_USER, { tool: props.tool });
}

/** The user answered a call that waited: which tool, and yes or no. */
export async function trackHeldCallAnswered(userId: string, props: { tool: string; approved: boolean }): Promise<void> {
  captureHeldCall(userId, EVENTS.HELD_CALL_ANSWERED, { tool: props.tool, approved: props.approved });
}

function captureHeldCall(userId: string, event: string, properties: Record<string, string | boolean>): void {
  try {
    getPosthog()?.capture({ distinctId: userId, event, properties });
  } catch (err) {
    console.warn(`[track] ${event} failed:`, err instanceof Error ? err.message : err);
  }
}

/** A skill run's call was held back because it would reach someone other
 * than the user. Under the user's id so it joins their other events; the
 * tool's listed name and the skill's slug, and nothing of the call: no
 * argument and no address. Reads nothing, so it adds no query to the tool
 * call it is sent from. Never throws. */
export async function trackSkillCallHeld(userId: string, props: { tool: string; skill: string }): Promise<void> {
  try {
    getPosthog()?.capture({
      distinctId: userId,
      event: EVENTS.SKILL_CALL_HELD,
      properties: { tool: props.tool, skill: props.skill },
    });
  } catch (err) {
    console.warn(`[track] ${EVENTS.SKILL_CALL_HELD} failed:`, err instanceof Error ? err.message : err);
  }
}

/** SCRUM-226 (and the scheduler's events on its own branch): a skill
 * lifecycle event (`skill_created`, `skill_updated`, `skill_forked`,
 * `skill_deleted`, `skill_run_*`, `skill_schedule_*`), captured the same way
 * every playground lifecycle event is. The event name is one of `EVENTS`;
 * the caller passes it through. Never throws. */
export async function trackSkillEvent(
  db: Database,
  userId: string,
  event: string,
  props: Record<string, unknown>
): Promise<void> {
  return captureForUser(db, userId, event, props);
}
