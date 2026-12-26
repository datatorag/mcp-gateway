import type { Database } from "@datatorag-mcp/db";
import { getMastra, DATATORAG_AGENT_ID } from "@/mastra";
import { RUN_ID_CONTEXT_KEY } from "@/mastra/llm-usage";
import { buildPluginRequestContext, SKILL_RUN_CALLS_KEY, SKILL_RUN_CONTEXT_KEY } from "@/mastra/mcp/client";
import { runAccountsFrom, skillRunMessage } from "@/lib/skills";
import { SKILL_RUN_MAX_STEPS } from "@/mastra/run-steps";
import { SKILL_RUN_TIMEOUT_MS } from "@/mastra/run-timeout";
import { listConnectedAccounts } from "../connected-accounts";
import { accessFor, usableAccounts } from "../access/access";
import { setThreadTitleIfEmpty } from "../playground/threads";
import { trackAgentRun } from "../track";
import type { EngineToolCall, RunEngine } from "./run";
import { callRecordOf, type CallRecord } from "./call-record";

/**
 * The scheduler's model turn (SCRUM-225): the same agent, the same message
 * the dashboard submits, the same per-request context the chat route builds
 * (identity, the run id the usage events carry, and the skill-run key that
 * puts the turn under the skill-run policy: nobody is there to ask, so a
 * call that would reach someone else is refused), on a thread the user
 * owns. What differs from the chat route is only that nothing streams to a
 * browser, so this awaits the turn and hands back its text and tool calls.
 */

/** Reads one tool result, whatever shape the runtime hands it in, into the
 * name, the text, the error flag and the gateway's not-connected mark the
 * classifier needs. The mark comes from the record the tool wrapper kept
 * from the uncapped result (`records`, by call id), so a result the cap
 * collapsed to text still carries it. Tolerant on
 * purpose: a shape this does not know becomes "a call with no text", never
 * a thrown error that would turn a finished run into a failed one. */
export function normalizeToolResult(raw: unknown, records?: ReadonlyMap<string, CallRecord>): EngineToolCall | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const payload = (r.payload && typeof r.payload === "object" ? r.payload : r) as Record<string, unknown>;
  const toolName = typeof payload.toolName === "string" ? payload.toolName : null;
  if (!toolName) return null;
  const result = payload.result ?? payload.output ?? null;
  // The record the tool wrapper kept from the uncapped result, when there is
  // one; the result as handed on otherwise (a tool the wrapper did not wrap).
  const kept = typeof payload.toolCallId === "string" ? records?.get(payload.toolCallId) : undefined;
  const args = payload.args && typeof payload.args === "object" ? (payload.args as Record<string, unknown>) : {};
  const record = kept ?? callRecordOf(toolName, args, result);
  return {
    toolName,
    resultText: resultToText(result),
    isError: record.isError,
    succeeded: record.succeeded,
    uses: record.uses,
    notConnected: record.mark,
    ...(record.heldForApproval ? { heldForApproval: true } : {}),
    ...(record.heldAsNever ? { heldAsNever: true } : {}),
  };
}

function resultToText(result: unknown): string | null {
  if (result == null) return null;
  if (typeof result === "string") return result;
  if (typeof result !== "object") return String(result);
  const r = result as Record<string, unknown>;
  if (Array.isArray(r.content)) {
    const texts = r.content
      .map((c) => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : ""))
      .filter(Boolean);
    if (texts.length) return texts.join("\n");
  }
  if (typeof r.text === "string") return r.text;
  try {
    return JSON.stringify(result);
  } catch {
    return null;
  }
}

/** What a run's record says when its turn stopped to wait for an approval.
 * A draft, kept in this one place. */
export const RUN_WAITED_FOR_APPROVAL =
  "The run stopped to wait for an approval, and nobody was there to give one.";

/**
 * Whether the runtime handed back a turn that is waiting on a person: the
 * finish reason it gives a suspended turn, or the thing it is waiting on.
 * Such a turn has an empty answer and would otherwise read as one that
 * finished.
 */
export function turnIsWaiting(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const r = result as { finishReason?: unknown; suspendPayload?: unknown };
  return r.finishReason === "suspended" || (r.suspendPayload !== undefined && r.suspendPayload !== null);
}

export function mastraEngine(db: Database): RunEngine {
  return async ({ userId, skill, threadId, runId, timezone }) => {
    const requestContext = buildPluginRequestContext({ userId });
    requestContext.set(RUN_ID_CONTEXT_KEY, runId);
    requestContext.set(SKILL_RUN_CONTEXT_KEY, skill.slug);
    // What the tool wrapper reads from each uncapped result, by call id.
    const records = new Map<string, CallRecord>();
    requestContext.set(SKILL_RUN_CALLS_KEY, records);
    void trackAgentRun(db, userId, { runId, runsUsed: 0, skill: skill.slug, trigger: "scheduled" });

    const agent = getMastra().getAgent(DATATORAG_AGENT_ID);
    const partial: EngineToolCall[] = [];
    try {
      const accounts = runAccountsFrom(await usableAccounts(await listConnectedAccounts(db, userId), accessFor(db, userId)));
      // The clock ends the message (SCRUM-242): the runner's time, the
      // schedule's zone, so "today" is the user's today and never a guess.
      const clock = { now: new Date(), zone: timezone ?? null };
      const abortSignal = AbortSignal.timeout(SKILL_RUN_TIMEOUT_MS);
      const result = await agent.generate(skillRunMessage(skill, accounts, clock), {
        memory: { thread: threadId, resource: userId },
        requestContext,
        runId,
        maxSteps: SKILL_RUN_MAX_STEPS,
        abortSignal,
        onStepFinish: (step: unknown) => {
          const s = step as { toolResults?: unknown[] };
          for (const raw of s.toolResults ?? []) {
            const call = normalizeToolResult(raw, records);
            if (call) partial.push(call);
          }
        },
      } as never);
      // The runtime resolves an aborted turn with an empty answer rather than
      // throwing, and an empty answer would be recorded as a run that worked.
      if (abortSignal.aborted) throw new Error("The run took too long and was stopped.");
      // Nobody is in this run, so it never says a person is watching and its
      // tools never wait. A turn that waits all the same has not finished.
      if (turnIsWaiting(result)) throw new Error(RUN_WAITED_FOR_APPROVAL);
      // A scheduled thread gets its title from the skill, not from the seeded
      // message's first line, which is the same for every run of every skill.
      void setThreadTitleIfEmpty(userId, threadId, skill.title).catch(() => undefined);
      const text = typeof (result as { text?: unknown }).text === "string" ? (result as { text: string }).text : "";
      const fromResult = ((result as { toolResults?: unknown[] }).toolResults ?? [])
        .map((raw) => normalizeToolResult(raw, records))
        .filter((c): c is EngineToolCall => c !== null);
      return { text, toolCalls: fromResult.length ? fromResult : partial };
    } catch (err) {
      // The calls made before the failure ride on the error, so a run that
      // mailed the user and then broke is still known to have mailed.
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { toolCalls: partial });
    }
  };
}
