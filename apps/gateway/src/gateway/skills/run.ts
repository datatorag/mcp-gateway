import type { Delivery, PauseReason, RunStatus } from "@datatorag-mcp/db";
import type { Skill } from "@/lib/skills";
import type { ClaimResult } from "../usage/period";
import { capStoredErrorMessage } from "../usage/write";
import { deriveThreadId, mintRunId } from "../playground/run-ownership";
import { runEmail } from "./notify";
import type { NotConnectedMark, NotConnectedReason } from "../not-connected";
import { CONNECTOR_REGISTRY } from "../connectors/registry";
import { requiredScopeForTool } from "../scope-grant";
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
  /** Whether the result arrived as a tool result object, whose error flag
   * could be read. A string (the agent's output cap collapses an oversized
   * unmarked result to one) has no flag, so `isError: false` on it is not a
   * known success. */
  outcomeKnown: boolean;
  /** The gateway's own not-connected mark (`NOT_CONNECTED_META_KEY`):
   * the service, the reason and, for a missing scope, the access to grant.
   * Null when the result carries none. Never read from the text. */
  notConnected: NotConnectedMark | null;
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
  status: "succeeded" | "reconnect";
  toolCalls: Record<string, number>;
  toolCallCount: number;
  selfDelivered: boolean;
  service: string | null;
  /** Why, for a reconnect outcome: `missing_scope` pauses as its own
   * reason and asks for the access, every other reason as a reconnect. */
  reason: NotConnectedReason | null;
  /** The access to grant, for a missing scope, when the mark names it. */
  access: string | null;
};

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

/** The connector a namespaced tool name belongs to, from its plugin slug. */
function serviceOfTool(toolName: string): string | null {
  const i = toolName.indexOf("__");
  if (i === -1) return null;
  const slug = toolName.slice(0, i);
  return CONNECTOR_REGISTRY.find((c) => c.pluginSlug === slug)?.id ?? null;
}

/** Whether a call after a missing-scope refusal did what the refusal
 * stopped: it is known to have succeeded (a result whose error flag was
 * read and is not set; capped text is never a known success), for the same service and, when the mark names the
 * access, a tool that needs that same access. The refusal names another
 * connected account that holds the access, so the agent retries there, and a
 * retry that worked means the run did not need the user. A success that
 * needed other access says nothing about the missing one. */
function clearedLater(mark: NotConnectedMark, later: EngineToolCall[]): boolean {
  return later.some(
    (c) =>
      c.outcomeKnown &&
      !c.isError &&
      !c.notConnected &&
      serviceOfTool(c.toolName) === mark.service &&
      (!mark.access || requiredScopeForTool(c.toolName)?.displayName === mark.access)
  );
}

/** Reads a finished turn into an outcome. A tool answer carrying the
 * gateway's not-connected mark makes the run a reconnect outcome whatever the
 * model said after it, for the first marked call's service and reason. The
 * one exception is a missing scope that a later call cleared
 * (`clearedLater`): that refusal is skipped, and the next mark, if any,
 * decides. The mark, never the text: a plugin or a vendor can write any
 * words, and only the gateway writes the mark. */
export function classifyRun(result: EngineResult): Classified {
  const counts = countTools(result.toolCalls);
  const calls = result.toolCalls;
  for (let i = 0; i < calls.length; i++) {
    const mark = calls[i]!.notConnected;
    if (!mark) continue;
    if (mark.reason === "missing_scope" && clearedLater(mark, calls.slice(i + 1))) continue;
    return { status: "reconnect", service: mark.service, reason: mark.reason, access: mark.access ?? null, ...counts };
  }
  return { status: "succeeded", service: null, reason: null, access: null, ...counts };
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
};

/** The pause a finished run asks for, before the failure count: a missing
 * scope is a reconnect outcome that pauses under its own reason, so the
 * dashboard asks for the access rather than a reconnect. */
function pauseFor(status: Exclude<RunStatus, "running">, reason: NotConnectedReason | null): PauseReason | undefined {
  if (status === "reconnect" && reason === "missing_scope") return "missing_scope";
  return PAUSE_FOR[status];
}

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
  let reason: NotConnectedReason | null = null;
  let access: string | null = null;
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
      reason = classified.reason;
      access = classified.access;
      counts = classified;
      resultText = result.text;
    } catch (err) {
      status = "failed";
      error = capStoredErrorMessage(err instanceof Error ? err.message : String(err));
      const partial = (err as { toolCalls?: EngineToolCall[] })?.toolCalls;
      if (Array.isArray(partial)) counts = countTools(partial);
    }
  }

  // Delivery: the skill's own email is the delivery only for a run that
  // finished. A run that mailed and then failed still owes the user one
  // message saying it failed, and only one.
  let delivered: Delivery;
  if (status === "succeeded" && counts.selfDelivered) {
    delivered = "skill_email";
  } else {
    delivered = (await notify(deps, userId, skill, {
      status,
      threadId,
      service,
      reason,
      access,
      error,
      resultText,
    }))
      ? "notification_email"
      : "thread_only";
  }

  await deps.store.finishRun(runRowId, {
    status,
    threadId: turnStarted ? threadId : null,
    toolCalls: counts.toolCalls,
    toolCallCount: counts.toolCallCount,
    delivered,
    error,
    finishedAt: deps.now(),
  });

  // Schedule state: a bad outcome stops the schedule with its reason; a
  // failure counts toward the auto-pause; a success clears the count.
  const failures = status === "failed" ? schedule.consecutiveFailures + 1 : 0;
  const pauseReason: PauseReason | null =
    pauseFor(status, reason) ?? (failures >= MAX_CONSECUTIVE_FAILURES ? "failures" : null);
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
    reason: NotConnectedReason | null;
    access: string | null;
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
    reason: input.reason,
    access: input.access,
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
