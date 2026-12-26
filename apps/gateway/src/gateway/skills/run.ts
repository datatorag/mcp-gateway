import type { Delivery, PauseReason, RunStatus } from "@datatorag-mcp/db";
import type { Skill } from "@/lib/skills";
import type { ClaimResult } from "../usage/period";
import { capStoredErrorMessage } from "../usage/write";
import { deriveThreadId, mintRunId } from "../playground/run-ownership";
import { runEmail } from "./notify";
import type { NotConnectedMark, NotConnectedReason } from "../not-connected";
import { heldCallsNote } from "../held-for-approval";
import type { CallUse } from "./call-record";
import type { ScheduleRow, ScheduleStore } from "./store";

/**
 * One scheduled skill run, from claim to history row to the one email
 * (SCRUM-225). Nobody is there, so every branch ends in a row that says what
 * happened and, for the three bad outcomes, a schedule that stopped itself
 * with the reason, and one message saying so.
 *
 * Everything with a side effect is injected: the engine (a model turn), the
 * allowance claim, the user lookup, the mail, the events and the clock. The
 * outcome table is therefore pinned in `run.test.ts` without a model or a
 * database, and the wiring lives in `scheduler.ts`.
 */

export const MAX_CONSECUTIVE_FAILURES = 3;

/** Tools that mean the skill delivered to the user itself, so our
 * notification would be a second message on top of theirs. Matched on the
 * tool name after the server prefix. */
export const SELF_DELIVERY_TOOLS = new Set(["gmail_send", "gmail_reply", "gmail_forward", "gmail_send_draft"]);

export type EngineToolCall = {
  toolName: string;
  /** The tool's text result, when it had one. */
  resultText: string | null;
  isError: boolean;
  /** The call did what it was asked, read from the uncapped result
   * (`CallRecord.succeeded`). */
  succeeded: boolean;
  /** The services and accesses the call exercised (`callUsesOf`). */
  uses: CallUse[];
  /** The gateway's own not-connected mark (`NOT_CONNECTED_META_KEY`):
   * the service, the reason and, for a missing scope, the access to grant.
   * Null when the result carries none. Never read from the text. */
  notConnected: NotConnectedMark | null;
  /** The gateway held the call back because it would reach someone other
   * than the user (`CallRecord.heldForApproval`). Left out, the call was not
   * held. Never read from the text. */
  heldForApproval?: boolean;
  /** The held call was held as a step a skill run never takes
   * (`CallRecord.heldAsNever`). Left out, a held call was held as one that
   * would reach someone else. */
  heldAsNever?: boolean;
};

export type EngineResult = { text: string; toolCalls: EngineToolCall[] };

/** A model turn under the user's id on the given thread. Throws on a failed
 * turn; a thrown error MAY carry the `toolCalls` made before it failed, so a
 * run that mailed the user and then broke is still known to have mailed. */
export type RunEngine = (args: {
  userId: string;
  skill: Skill;
  threadId: string;
  runId: string;
  /** The schedule's zone, so the run message can say what day it is
   * where the user lives (SCRUM-242). */
  timezone?: string;
}) => Promise<EngineResult>;

export type RunDeps = {
  store: ScheduleStore;
  engine: RunEngine;
  claim: (userId: string) => Promise<ClaimResult>;
  user: (userId: string) => Promise<{ email: string; name: string | null } | null>;
  sendEmail: (email: {
    to: string;
    toName: string | null;
    subject: string;
    text: string;
    html: string;
  }) => Promise<boolean>;
  track: (event: string, userId: string, props: Record<string, unknown>) => void;
  baseUrl: string;
  now: () => Date;
};

export type Classified = {
  status: "succeeded" | "reconnect" | "missing_scope";
  toolCalls: Record<string, number>;
  toolCallCount: number;
  selfDelivered: boolean;
  service: string | null;
  /** Why, for a reconnect outcome: `missing_scope` pauses as its own
   * reason and asks for the access, every other reason as a reconnect. */
  reason: NotConnectedReason | null;
  /** The access to grant, for a missing scope, when the mark names it. */
  access: string | null;
  /** The account that lacks it, for a missing scope, when the mark names it. */
  account: string | null;
  /** Missing scopes the run met that did NOT pause it (another call
   * covered the access), once each, for a line in the summary email. */
  gaps: AccessGap[];
};

/** An account the run found without an access, while another call had it. */
export type AccessGap = { service: string; access: string | null; account: string | null };

function bareName(toolName: string): string {
  const i = toolName.indexOf("__");
  return i === -1 ? toolName : toolName.slice(i + 2);
}

export function countTools(calls: EngineToolCall[]): {
  toolCalls: Record<string, number>;
  toolCallCount: number;
  selfDelivered: boolean;
} {
  const toolCalls: Record<string, number> = {};
  let selfDelivered = false;
  for (const c of calls) {
    toolCalls[c.toolName] = (toolCalls[c.toolName] ?? 0) + 1;
    if (!c.isError && SELF_DELIVERY_TOOLS.has(bareName(c.toolName))) selfDelivered = true;
  }
  return { toolCalls, toolCallCount: calls.length, selfDelivered };
}

/** The calls the gateway held back, by the name each tool is listed under,
 * in the order the run met them. A held call is an errored call to
 * `countTools`: counted, and never a delivery. */
function heldCalls(calls: EngineToolCall[]): HeldCalls {
  const held: HeldCalls = { reaching: {}, never: {} };
  for (const c of calls) {
    if (c.heldForApproval !== true) continue;
    // Under the reason the held answer carried, not the tool's name.
    const under = c.heldAsNever === true ? held.never : held.reaching;
    under[c.toolName] = (under[c.toolName] ?? 0) + 1;
  }
  return held;
}

/** The held calls of a run, each tool counted under the reason it was held
 * for: it would reach someone else, or a skill run never takes the step. */
type HeldCalls = { reaching: Record<string, number>; never: Record<string, number> };

/** Whether any call in the run succeeded for the mark's service and access
 * (any service call, when the mark names no access). */
function coveredInRun(mark: NotConnectedMark, calls: EngineToolCall[]): boolean {
  return calls.some(
    (c) =>
      c.succeeded &&
      c.uses.some((u) => u.service === mark.service && (!mark.access || u.access === mark.access))
  );
}

/** Reads a finished turn into an outcome. A tool answer carrying the
 * gateway's not-connected mark makes the run a reconnect outcome whatever the
 * model said after it, for the first such call's service and reason. A
 * missing scope is the one exception: it pauses only when no call in the
 * whole run, before or after it and on any account, succeeded for that same
 * service and access (`coveredInRun`); a covered one is skipped and the next
 * mark, if any, decides. The mark, never the text: a plugin or a vendor can
 * write any words, and only the gateway writes the mark. */
export function classifyRun(result: EngineResult): Classified {
  const counts = countTools(result.toolCalls);
  const calls = result.toolCalls;
  // Every covered missing scope in the run, wherever it falls, so a pause
  // for another access can still name them.
  const gaps: AccessGap[] = [];
  for (const c of calls) {
    const mark = c.notConnected;
    if (!mark || mark.reason !== "missing_scope" || !coveredInRun(mark, calls)) continue;
    const gap = { service: mark.service, access: mark.access ?? null, account: mark.account ?? null };
    if (!gaps.some((g) => g.service === gap.service && g.access === gap.access && g.account === gap.account)) gaps.push(gap);
  }
  for (const c of calls) {
    const mark = c.notConnected;
    if (!mark) continue;
    if (mark.reason === "missing_scope" && coveredInRun(mark, calls)) continue;
    return {
      status: mark.reason === "missing_scope" ? "missing_scope" : "reconnect",
      service: mark.service,
      reason: mark.reason,
      access: mark.access ?? null,
      account: mark.account ?? null,
      gaps,
      ...counts,
    };
  }
  return { status: "succeeded", service: null, reason: null, access: null, account: null, gaps, ...counts };
}

export type RunReport = {
  runRowId: string;
  runId: string;
  threadId: string;
  status: Exclude<RunStatus, "running">;
  delivered: Delivery;
};

const PAUSE_FOR: Partial<Record<Exclude<RunStatus, "running">, PauseReason>> = {
  refused: "allowance",
  reconnect: "reconnect",
  missing_scope: "missing_scope",
};

export async function runSchedule(schedule: ScheduleRow, skill: Skill, deps: RunDeps): Promise<RunReport> {
  const { userId } = schedule;
  const runId = mintRunId(userId);
  const runRowId = await deps.store.startRun({
    scheduleId: schedule.id,
    userId,
    skillSlug: skill.slug,
    runId,
  });
  // One thread per run, owned by the user by derivation, so it lists in
  // their conversations exactly as a manual run does.
  const threadId = deriveThreadId(userId, `skill-run:${runRowId}`);
  const startedAt = deps.now();

  let status: Exclude<RunStatus, "running">;
  let counts = { toolCalls: {} as Record<string, number>, toolCallCount: 0, selfDelivered: false };
  let service: string | null = null;
  let access: string | null = null;
  let account: string | null = null;
  let gaps: AccessGap[] = [];
  let held: HeldCalls = { reaching: {}, never: {} };
  let error: string | null = null;
  let resultText = "";
  let turnStarted = false;

  const claim = await deps.claim(userId);
  if (!claim.ok) {
    status = "refused";
  } else {
    turnStarted = true;
    deps.track("skill_run_started", userId, {
      skill: skill.slug,
      trigger: "scheduled",
      surface: "scheduler",
      schedule_id: schedule.id,
    });
    try {
      const result = await deps.engine({ userId, skill, threadId, runId, timezone: schedule.timezone });
      const classified = classifyRun(result);
      status = classified.status;
      service = classified.service;
      access = classified.access;
      account = classified.account;
      gaps = classified.gaps;
      counts = classified;
      held = heldCalls(result.toolCalls);
      resultText = result.text;
    } catch (err) {
      status = "failed";
      error = capStoredErrorMessage(err instanceof Error ? err.message : String(err));
      const partial = (err as { toolCalls?: EngineToolCall[] })?.toolCalls;
      if (Array.isArray(partial)) {
        counts = countTools(partial);
        held = heldCalls(partial);
      }
    }
  }

  // Delivery: the skill's own email is the delivery only for a run that
  // finished. A run that mailed and then failed still owes the user one
  // message saying it failed, and only one. A finished run that met a
  // missing access another call covered also gets our summary, so the gap
  // is said somewhere.
  let delivered: Delivery;
  if (status === "succeeded" && counts.selfDelivered && gaps.length === 0) {
    delivered = "skill_email";
  } else {
    delivered = (await notify(deps, userId, skill, {
      status,
      threadId,
      service,
      access,
      account,
      gaps,
      error,
      resultText,
    }))
      ? "notification_email"
      : "thread_only";
  }

  // The row says which tools were held back, before a failure's own message
  // so the cap cannot cut it off. The email above was given the failure's
  // message alone, so its words are the same with or without a held call.
  const heldNote = heldCallsNote(held.reaching, held.never);
  const rowError = heldNote ? capStoredErrorMessage(error ? `${heldNote} ${error}` : heldNote) : error;

  await deps.store.finishRun(runRowId, {
    status,
    threadId: turnStarted ? threadId : null,
    toolCalls: counts.toolCalls,
    toolCallCount: counts.toolCallCount,
    delivered,
    error: rowError,
    finishedAt: deps.now(),
  });

  // Schedule state: a bad outcome stops the schedule with its reason; a
  // failure counts toward the auto-pause; a success clears the count.
  const failures = status === "failed" ? schedule.consecutiveFailures + 1 : 0;
  const pauseReason: PauseReason | null =
    PAUSE_FOR[status] ?? (failures >= MAX_CONSECUTIVE_FAILURES ? "failures" : null);
  await deps.store.patchSchedule(schedule.id, {
    consecutiveFailures: failures,
    lastRunAt: startedAt,
    ...(pauseReason ? { paused: true, pausedReason: pauseReason } : {}),
  });
  if (pauseReason) {
    deps.track("skill_schedule_paused", userId, {
      skill: skill.slug,
      by: "system",
      reason: pauseReason,
      schedule_id: schedule.id,
    });
  }

  deps.track("skill_run_finished", userId, {
    skill: skill.slug,
    trigger: "scheduled",
    status,
    delivered,
    tool_calls: counts.toolCallCount,
    schedule_id: schedule.id,
  });

  return { runRowId, runId, threadId, status, delivered };
}

async function notify(
  deps: RunDeps,
  userId: string,
  skill: Skill,
  input: {
    status: Exclude<RunStatus, "running">;
    threadId: string;
    service: string | null;
    access: string | null;
    account: string | null;
    gaps: AccessGap[];
    error: string | null;
    resultText: string;
  }
): Promise<boolean> {
  const user = await deps.user(userId);
  if (!user) return false;
  const email = runEmail({
    status: input.status,
    skillTitle: skill.title,
    threadUrl: `${deps.baseUrl}/dashboard/agent?thread=${encodeURIComponent(input.threadId)}`,
    connectionsUrl: `${deps.baseUrl}/dashboard/connections`,
    billingUrl: `${deps.baseUrl}/dashboard/billing`,
    skillsUrl: `${deps.baseUrl}/dashboard/skills`,
    service: input.service,
    access: input.access,
    account: input.account,
    gaps: input.gaps,
    error: input.error,
    resultText: input.resultText,
  });
  try {
    return await deps.sendEmail({ to: user.email, toName: user.name, ...email });
  } catch (err) {
    console.warn("[skills] run email failed", err);
    return false;
  }
}
