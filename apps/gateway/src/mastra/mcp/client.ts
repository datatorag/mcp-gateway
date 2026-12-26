import { RequestContext } from "@mastra/core/request-context";
import type { ToolsInput } from "@mastra/core/agent";
import { jsonSchema, type JSONSchema7 } from "ai";
import { createMcpServer, BUILT_IN_TOOLS } from "@/gateway/mcp-server";
import { connectInProcess } from "@/gateway/in-process-client";
import { crossingCallOptions } from "@/gateway/crossing-call";
import { NAMESPACE_SEPARATOR } from "@/gateway/plugin-manager";
import { getSkillBySlug } from "@/lib/skills";
import { ConnectionPool } from "@/gateway/pool";
import { classifyWrite } from "@/gateway/playground/tools";
import { dispatchedBefore, dispatchOnce, type DispatchOutcome } from "@/gateway/playground/run-registry";
import { hasUpstreamCallRule, upstreamCallMayChangeData } from "@/gateway/upstream-tools";
import { capToolOutput } from "@/gateway/playground/cap";
import { callRecordOf, type CallRecord } from "@/gateway/skills/call-record";
import { heldForApprovalResult, unmatchedApprovalResult, withoutHeldForApprovalMark } from "@/gateway/held-for-approval";
import { listConnectedAccounts } from "@/gateway/connected-accounts";
import { resolveUserEmail } from "@/gateway/user-email";
import { trackPlaygroundCallHeld, trackSkillCallHeld, trackUnapprovedCall, type CallRefusalReason } from "@/gateway/track";
import { EPHEMERAL_CACHE_OPTIONS } from "@/mastra/agents/datatorag";
import { getDb } from "@/lib/db";
import { getEnv } from "@datatorag-mcp/config";
import type { Database } from "@datatorag-mcp/db";
import { buildIntrospectionTools } from "@/mastra/tools/introspection";
import { offeredServiceIdsFor } from "@/gateway/service-launch";
import { ownAddresses, skillRunApproval, skillRunApprovalCardOn, skillRunNeedsPerson, skillRunNeverRuns } from "./skill-run-gate";
import { skillRunIntrospection, skillRunTools } from "./skill-run-tools";

/**
 * The dashboard agent's connection to the gateway's own MCP (SCRUM-188).
 *
 * The agent is an ORDINARY CLIENT of the same MCP server every external
 * client talks to, constructed in-process with the authenticated session's
 * userId. Ruled by Manuel: the agent should just be another client
 * connecting to our MCP; the only difference is that the user is already
 * authenticated because they already logged in.
 *
 * What that dissolves, deliberately, relative to the previous design where
 * the agent wired straight to the plugin processes:
 *
 *  - No token loading, scope threading, or per-server credential context:
 *    the MCP server resolves the per-call token, account, and scope gate
 *    itself, exactly as it does for every client.
 *  - No per-user client cache, sweep, or token fingerprint: the pair is
 *    constructed per request and garbage-collected with it. The registry
 *    read it costs per turn is the read the old path also made per turn.
 *  - NO METERING HERE. One tool call is one event, emitted at the MCP
 *    layer. The agent layer emits nothing and meters nothing — not a
 *    reduced count, no count at all (per SCRUM-188). Client identity on
 *    the event (SCRUM-189) is how agent traffic stays attributable.
 *
 * What stays agent-side: the write-approval WIRING (the policy is
 * gateway-side; see requireApprovalFor), the prompt-cache breakpoint, the
 * output cap, and the UI-action introspection tools.
 */

/** Request-context key holding the id of the user the request is running as. */
export const USER_ID_CONTEXT_KEY = "userId";

/** Request-context key set to the skill slug when the turn is a SKILL RUN
 * (SCRUM-223). A skill run has its own approval policy (see
 * skill-run-gate.ts); the tool wrapper reads this key to swap the policy for
 * that one request. Null on every ordinary turn, where the write gate stays
 * exactly as it was; only a string names a skill run. */
export const SKILL_RUN_CONTEXT_KEY = "skillRun";

/** Request-context key set to `true` when a person started the skill run and
 * is watching it. Only the dashboard chat route sets it. Anything else means
 * nobody is there: a scheduled run leaves it false, and such a run never
 * waits for anyone. */
export const SKILL_RUN_ATTENDED_KEY = "skillRunAttended";

/** What the skill filter left for the model (SCRUM-255): the count of tools
 * handed to it and how many of those are gateway built-ins. Written by the
 * resolver on a skill run, read by the generation telemetry. Absent on an
 * ordinary turn. */
export const SKILL_TOOL_COUNT_KEY = "skillToolCount";
export const SKILL_BUILTIN_COUNT_KEY = "skillBuiltinCount";

/** Request-context key a scheduled run sets to a `Map<toolCallId,
 * CallRecord>` (SCRUM-225): the tool wrapper fills it from each uncapped
 * result, and the engine reads it back. Null on every other turn, where the
 * wrapper records nothing; only a map is written to. */
export const SKILL_RUN_CALLS_KEY = "skillRunCalls";

/** Request-context key holding the ids of the tool calls the user approved
 * in this request, a `Set<string>`. The chat route sets it when it is posted
 * an approval answer, from the answers it verified, and the tools take an id
 * out as they dispatch its call. It starts empty: a turn with no answer in
 * it approves nothing. Anything that is not a set approves nothing either. */
export const APPROVED_CALLS_KEY = "approvedCalls";

/** Request-context key holding the runs each approved call was approved
 * under in this request, a `Map<string, Set<string>>` from a call's id to
 * run ids. The chat route sets it beside the approved calls, from the same
 * answers: an approval names a run and a call of that run. The tools read
 * it to know which call they are dispatching, so that each is dispatched at
 * most once. It starts empty. A call with no run named here is dispatched
 * for nobody, and anything that is not a map names none. */
export const APPROVED_CALL_RUNS_KEY = "approvedCallRuns";

/** Request-context key holding the ids of the tool calls the user declined
 * in this request, a `Set<string>`. The chat route sets it beside the
 * approved calls, from the same answers. The tools never dispatch a call
 * whose id is here. It starts empty. */
export const DECLINED_CALLS_KEY = "declinedCalls";

/** Request-context key set to `true` when this leg may take a step a skill
 * run never takes (a tool the table classes `never`). Only the dashboard
 * chat route sets it, and only for an ordinary conversation: on a fresh
 * turn, and on an answer leg when its own record says every run being
 * resumed is an ordinary one. It starts false, so a leg the route could not
 * vouch for (a resumed run with no record, or one of them a skill run) and
 * every request built anywhere else holds such a step back. Anything but
 * `true` holds it back. */
export const NEVER_STEPS_ALLOWED_KEY = "neverStepsAllowed";

/** The part of the runtime's tool-execution context the wrapper reads. The
 * call's id is `toolCallId` for a tool handed over as a plain object, and
 * `agent.toolCallId` for one built with the runtime's own tool helper. */
type ToolCallContext = {
  toolCallId?: string;
  agent?: { toolCallId?: string };
  requestContext?: { get: (key: string) => unknown };
};

/** How the in-process client introduces itself at the MCP initialize
 * handshake. Lands as client_name on every tool_call event (SCRUM-189), so
 * agent traffic stays separable from external clients without a second
 * event or a special-cased surface. */
export const AGENT_CLIENT_NAME = "datatorag-agent";

/** The OAuth client id dashboard sessions authenticate under (the same
 * literal auth.ts stamps on web session tokens). The agent acts inside that
 * session, so its calls carry the session's own client id — nothing is
 * minted for the agent, per the ruling that it needs no second identity. */
export const WEB_OAUTH_CLIENT_ID = "web";

/**
 * Every request-context key that decides what a request's tools may do, with
 * the value each starts at: the one that means "not".
 *
 * A request's tools take their policy from that request alone. So no such
 * key is ever left without a value: the context is built holding all of
 * them, and a request that is a skill run, is watched, or answers a card
 * sets its own over these. The runtime keeps the context of a run that is
 * waiting and offers its keys to the request that resumes it, for any key
 * that request has no value for; a key that always has one takes nothing
 * from an earlier request. Each reader treats the starting value as it
 * would a key that is not there.
 *
 * A new key that decides policy is added here, or `request-context.test.ts`
 * fails. The sets are made new for each context.
 */
export const POLICY_CONTEXT_DEFAULTS: Readonly<Record<string, () => unknown>> = {
  /** Not a skill run. */
  [SKILL_RUN_CONTEXT_KEY]: () => null,
  /** Nobody is watching. */
  [SKILL_RUN_ATTENDED_KEY]: () => false,
  /** No call was approved in this request. */
  [APPROVED_CALLS_KEY]: () => new Set<string>(),
  /** No call was approved under any run in this request. */
  [APPROVED_CALL_RUNS_KEY]: () => new Map<string, Set<string>>(),
  /** No call was declined in this request. */
  [DECLINED_CALLS_KEY]: () => new Set<string>(),
  /** Nothing keeps a record of each call. */
  [SKILL_RUN_CALLS_KEY]: () => null,
  /** A step a skill run never takes is not taken on this leg. */
  [NEVER_STEPS_ALLOWED_KEY]: () => false,
};

/** Builds the per-request identity the tool resolver reads from.
 *
 * Must be a real RequestContext, not a plain object that looks like one: the
 * value is consumed via `.get()` inside the resolver and the model factory,
 * so an object literal type-errors here and would fail at call time rather
 * than at construction. Token/account/scope threading is gone (SCRUM-188):
 * identity is the only thing the agent layer still carries, beside the
 * policy keys, which all start at "not" (`POLICY_CONTEXT_DEFAULTS`). */
export function buildPluginRequestContext(opts: { userId: string }): RequestContext {
  const requestContext = new RequestContext();
  requestContext.set(USER_ID_CONTEXT_KEY, opts.userId);
  for (const [key, startsAt] of Object.entries(POLICY_CONTEXT_DEFAULTS)) requestContext.set(key, startsAt());
  return requestContext;
}

/** Shared across requests because a ConnectionPool is per-plugin-server and
 * credential-free by invariant (per-user tokens always take the one-shot
 * path inside the MCP server). Only legacy non-service plugins ever touch
 * it, but the server constructor requires one. */
const agentPool = new ConnectionPool();

/** Declared approvals for the gateway built-ins, read from the same registry
 * object a new built-in is added to. Everything else classifies by name. */
const BUILTIN_APPROVAL: ReadonlyMap<string, "read" | "write"> = new Map(
  BUILT_IN_TOOLS.map((t) => [t.definition.name, t.approval])
);

/**
 * Whether a tool named `name` needs user approval before running (SCRUM-188).
 *
 * Built-ins use their DECLARED approval (they live outside the plugin
 * registry, so the name classifier's snapshot never covers them); every
 * other name goes through classifyWrite, whose default is fail-closed: a
 * name it does not recognise requires approval. There is no third source.
 */
export function requireApprovalFor(name: string): boolean {
  const declared = BUILTIN_APPROVAL.get(name);
  if (declared !== undefined) return declared === "write";
  return classifyWrite(name);
}

/**
 * The approval a tool is wrapped with (SCRUM-511): the name's answer, or,
 * for a vendor tool whose one name covers both describing and changing
 * (PostHog's `exec`), a per-call answer from the call's own arguments. A
 * call it cannot read as harmless needs approval, and a tool the name gate
 * already lets through is never made stricter or looser here.
 */
function approvalOf(name: string, byName: (name: string) => boolean): boolean | ((input: unknown) => boolean) {
  const needed = byName(name);
  // Every other tool keeps the plain answer its name gives.
  if (!needed || !hasUpstreamCallRule(name)) return needed;
  return (input: unknown) =>
    upstreamCallMayChangeData(name, input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {}) ?? true;
}

/** The own-address set of a skill run that was given none. */
const NO_ADDRESSES: ReadonlySet<string> = new Set();

/** The MCP tool-definition fields the wrapper consumes. */
type McpToolDef = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
};

/** For each tool `wrapMcpTools` built, whether it will hold a call back
 * instead of calling its tool, asked with the call's arguments and the
 * context the call is run with. `approvedCallsOnly` asks it before it puts
 * a call on the record of dispatched calls: a call that is held back was
 * not dispatched. A tool that is not here holds nothing back. */
const holdsBack = new WeakMap<object, (input: unknown, ctx?: ToolCallContext) => boolean>();

/**
 * Wraps the MCP server's tool list into the agent runtime's tool shape.
 *
 * EVERY tool the model can see passes through here — there is no path that
 * puts a tool in front of the model without the approval requirement being
 * set, which is the property that makes the gate a gate rather than a
 * habit. (The three UI-action introspection tools are merged after this set
 * and DECLARE their own approvals; the boundary suite asserts both groups.)
 *
 * Injectable for tests: callers pass the connected client's methods.
 */
export function wrapMcpTools(
  defs: McpToolDef[],
  callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>,
  opts?: {
    /** SCRUM-223: this request is a skill run. The approval policy comes
     * from skill-run-gate.ts instead of the write gate: nothing prompts, and
     * a call that would reach someone other than the user is refused before
     * it is dispatched. */
    skillRun?: boolean;
    /** This skill run asks the person watching it: a call that would reach
     * someone other than the user waits for their answer on the approval
     * card. Each tool then carries the per-call question as its
     * `requireApproval`, and `execute` refuses nothing by rule: the caller
     * holds the set to the answers given, with `approvedCallsOnly`, as it
     * does on an ordinary turn. Left out, the run refuses such a call. */
    asksPerson?: boolean;
    /** The user's own addresses, as `ownAddresses` builds them, for a skill
     * run. Left out, it is the empty set: every send is refused, and the
     * user's own work still runs. */
    own?: ReadonlySet<string>;
    /** Told the listed name of each call that was held back, in a skill run
     * or on a leg that may not take a step a skill run never takes, and
     * nothing of the call. A throw from it never reaches the call. */
    onHeld?: (toolName: string) => void;
    /** This leg, which is not a skill run's, may take a step a skill run
     * never takes: an ordinary conversation's fresh turn, or an answer leg
     * whose every resumed run is on record as ordinary. Left out, or
     * anything but `true`, such a step is held back, as in a skill run: the
     * run being resumed may be a skill run nobody can vouch against. */
    neverStepsAllowed?: boolean;
  }
): ToolsInput {
  const skillRun = Boolean(opts?.skillRun);
  const neverStepsAllowed = !skillRun && opts?.neverStepsAllowed === true;
  const approvalFor = skillRun ? skillRunApproval : requireApprovalFor;
  const own = opts?.own ?? NO_ADDRESSES;
  // A skill run either asks the person or refuses by rule, never both.
  const asksPerson = skillRun && opts?.asksPerson === true;
  const resolved: ToolsInput = {};
  for (const def of defs) {
    // A call a skill run never makes, by the tool's name alone. It asks for
    // no approval in any skill run, so no answer can stand for one, and
    // `execute` below holds it back whether the run asks or not. The same
    // on a leg that is not a skill run's and was not told it may take such
    // a step: a resumed run nothing on record says is an ordinary one.
    const never = !neverStepsAllowed && skillRunNeverRuns(def.name);
    // A step a skill run never takes, on a leg that may not take it: a
    // skill run's, or a resumed run's that nothing on record says is an
    // ordinary one. A call that waited for an answer is run by the tool its
    // own leg was handed, so what this leg may do is read from the context
    // the call is run with, the resuming request's, and not from what the
    // tool was wrapped with. With no context, what it was wrapped with
    // decides. Read with the call's arguments: the raw Google call is such
    // a step only when they name a method that deletes for good.
    const neverNow = (args: Record<string, unknown>, ctx?: ToolCallContext): boolean => {
      const context = ctx?.requestContext;
      const mayNow = !skillRun && (context ? context.get(NEVER_STEPS_ALLOWED_KEY) === true : neverStepsAllowed);
      return !mayNow && skillRunNeverRuns(def.name, args);
    };
    // In a run that does not ask, a call that reaches anyone other than the
    // user does not go out on the run's own say.
    const waitsForNobody = (args: Record<string, unknown>): boolean =>
      skillRun && !asksPerson && skillRunNeedsPerson(def.name, args, own);
    resolved[def.name] = {
      description: def.description ?? "",
      inputSchema: jsonSchema(def.inputSchema as JSONSchema7),
      // Per call, on the call's own arguments, when the run asks: the same
      // decision, with the same name and addresses, that a run which does
      // not ask refuses on in `execute` below.
      requireApproval: never
        ? // Held back whatever is answered, so nothing asks.
          false
        : asksPerson
          ? // A call the run never makes asks nothing either: the raw call
            // is one by its arguments, so that is read per call, first.
            (input: unknown) => !skillRunNeverRuns(def.name, input ?? {}) && skillRunNeedsPerson(def.name, input ?? {}, own)
          : approvalOf(def.name, approvalFor),
      // The result is returned as the MCP server shaped it — including its
      // worded scope refusals and error rewrites — capped for context size.
      // No metering, no rewriting, no account handling here: the server did
      // all of that, for this client like any other.
      execute: async (input: unknown, ctx?: ToolCallContext) => {
        // The arguments as the model sent them. Nothing here adds to them or
        // takes from them, so what a skill run decides on below is what is
        // dispatched.
        const args = (input ?? {}) as Record<string, unknown>;
        // A skill run records what it needs from the UNCAPPED result beside
        // it (SCRUM-225); the model sees only the capped one, as before.
        // Only a map this request was given is written to.
        const kept = ctx?.requestContext?.get(SKILL_RUN_CALLS_KEY);
        const records = kept instanceof Map ? (kept as Map<string, CallRecord>) : undefined;
        const record = (result: unknown) => {
          if (records && ctx?.toolCallId) records.set(ctx.toolCallId, callRecordOf(def.name, args, result));
        };
        // The held-back answer, in the held tool's own words: a step a skill
        // run never takes says so, and a call that would reach someone else
        // says that. A leg that is not a skill run's is not told it is one:
        // the person may have approved this call's card in an ordinary
        // conversation, and the answer says the approval could not be
        // matched. The tool is never called.
        const heldBack = () => {
          const refusal = skillRun ? heldForApprovalResult(def.name, args) : unmatchedApprovalResult();
          record(refusal);
          try {
            opts?.onHeld?.(def.name);
          } catch {
            // Whoever listens must not be able to change the answer.
          }
          return capToolOutput(refusal);
        };
        // A step a skill run never takes, on a leg that may not take it
        // (`neverNow` above). Held here, where no approval is read.
        if (neverNow(args, ctx)) return heldBack();
        if (skillRun) {
          // In a run that does not ask, a call that reaches anyone other
          // than the user does not go out on the run's own say: the tool is
          // never called, and the answer is the gateway's fixed refusal,
          // recorded like any other result. A run that asks refuses nothing
          // here: its calls are held to the person's answers by
          // `approvedCallsOnly`, around this.
          if (waitsForNobody(args)) return heldBack();
          // Only the refusal above carries the held mark: it is taken out of
          // whatever a tool answered, so no plugin or vendor can set it.
          const result = withoutHeldForApprovalMark(await callTool(def.name, args));
          record(result);
          return capToolOutput(result);
        }
        const result = await callTool(def.name, args);
        record(result);
        return capToolOutput(result);
      },
    } as ToolsInput[string];
    // The same two questions `execute` asks, for whoever holds this tool to
    // approvals: a call it holds back is not one that is dispatched.
    holdsBack.set(resolved[def.name] as object, (input, ctx) => {
      const args = (input ?? {}) as Record<string, unknown>;
      return neverNow(args, ctx) || waitsForNobody(args);
    });
  }
  return applyPromptCacheBreakpoint(resolved);
}

/**
 * A skill run's own addresses, read once for the request: the addresses of
 * every account the user has connected in their personal space, and the
 * address they sign in with.
 *
 * It fails closed and never fails the turn. If the accounts cannot be read
 * the set is empty, so the run keeps working on the user's own things and
 * every send is refused. The sign-in reader answers null when it cannot
 * read, which leaves that one address out.
 */
async function skillRunOwnAddresses(db: Database, userId: string): Promise<ReadonlySet<string>> {
  try {
    const [accounts, signIn] = await Promise.all([listConnectedAccounts(db, userId), resolveUserEmail(db, userId)]);
    return ownAddresses(
      accounts.map((account) => account.accountEmail),
      signIn
    );
  } catch (err) {
    // The message only: an error from a query can carry the values it was given.
    console.warn(
      `[skill-run] own addresses could not be read for user=${userId}: ${err instanceof Error ? err.message : "unknown error"}`
    );
    return NO_ADDRESSES;
  }
}

/** What the model is told when a call that asks for approval is refused
 * because none was verified for it. A draft, kept in this one place. It
 * carries nothing of the call. */
export const UNAPPROVED_CALL_MESSAGE =
  "Not done. This change needs your approval, and none was given for it. Nothing was changed. Ask again and approve the card when it appears.";

/** Takes this call's approval, if the user gave one in this request: its id
 * is one of those the chat route verified and put on the request context,
 * and it is taken out as it is used, so one approval dispatches one call. A
 * call with no id, and a request that carries no such set, was approved by
 * nobody. */
function takeApproval(ctx: ToolCallContext | undefined): boolean {
  const approved = ctx?.requestContext?.get(APPROVED_CALLS_KEY);
  const callId = ctx?.toolCallId ?? ctx?.agent?.toolCallId;
  return approved instanceof Set && typeof callId === "string" && callId !== "" && approved.delete(callId);
}

/** What the model is told when a call is refused because the gate has
 * dispatched that call before: the call of the same run with the same id.
 * Said for that refusal and no other. Kept in this one place. It carries
 * nothing of the call.
 *
 * It says the call was attempted, and nothing of how it ended: a call is on
 * the gate's record from the moment it is dispatched, whatever its result. */
export const ALREADY_DISPATCHED_CALL_MESSAGE =
  "Not run again. This call was already run once on the approval given for it. Do not retry it; tell the user it was already attempted, and to check its result before asking for it again.";

/** The sentence a refused call is answered with, by the rule that refused
 * it. The one place the two are paired: a refusal names its rule, and its
 * sentence is read from here. */
const REFUSAL_SENTENCE: Record<CallRefusalReason, string> = {
  not_approved: UNAPPROVED_CALL_MESSAGE,
  already_dispatched: ALREADY_DISPATCHED_CALL_MESSAGE,
};

/** Puts this call on the record of dispatched calls, unless the gate has
 * dispatched it before (`dispatchOnce` in the run registry), and says which:
 * recorded now, dispatched before, or not identified.
 *
 * A call is the run it belongs to and its id. The runtime hands a tool the
 * id and not the run, so the run is the one this request approved the call
 * under (`APPROVED_CALL_RUNS_KEY`), and the entry is kept in the share of
 * the user the request runs as. A request that names no run for the call,
 * or no user, identifies no call: nothing is recorded for it, and it is
 * never read as a call that was dispatched. */
function recordDispatch(ctx: ToolCallContext | undefined): DispatchOutcome {
  const userId = ctx?.requestContext?.get(USER_ID_CONTEXT_KEY);
  const runs = ctx?.requestContext?.get(APPROVED_CALL_RUNS_KEY);
  const callId = ctx?.toolCallId ?? ctx?.agent?.toolCallId;
  if (typeof userId !== "string" || typeof callId !== "string" || !(runs instanceof Map)) return "unidentified";
  const under: unknown = runs.get(callId);
  return under instanceof Set ? dispatchOnce(userId, under, callId) : "unidentified";
}

/** Whether the gate has dispatched this call before, read from the same
 * record and by the same run and id, with nothing recorded. Asked of a call
 * its tool will hold back: such a call is not dispatched now, so it is not
 * put on the record, and one that is there already is still refused as
 * one. */
function alreadyDispatched(ctx: ToolCallContext | undefined): boolean {
  const runs = ctx?.requestContext?.get(APPROVED_CALL_RUNS_KEY);
  const callId = ctx?.toolCallId ?? ctx?.agent?.toolCallId;
  if (typeof callId !== "string" || !(runs instanceof Map)) return false;
  const under: unknown = runs.get(callId);
  return under instanceof Set && dispatchedBefore(under, callId);
}

/** Whether the user declined this call in this request: its id is one of
 * those the chat route read a no for. */
function declinedInThisRequest(ctx: ToolCallContext | undefined): boolean {
  const declined = ctx?.requestContext?.get(DECLINED_CALLS_KEY);
  const callId = ctx?.toolCallId ?? ctx?.agent?.toolCallId;
  return declined instanceof Set && typeof callId === "string" && declined.has(callId);
}

/**
 * Holds every tool that asks for approval to the approvals this request
 * verified.
 *
 * The runtime asks the user, through each tool's `requireApproval`, which
 * this leaves exactly as it is. This is the other half, and it does not rest
 * on the runtime having asked: a call that needs approval is dispatched only
 * when its id is among the calls the user approved in this request
 * (`APPROVED_CALLS_KEY`). Any other such call is refused here, the tool is
 * never called, and the answer is one fixed sentence as a failed call.
 *
 * Whether a call needs approval is the tool's own `requireApproval`. Only
 * `false`, or none at all, asks for nothing, and such a tool is handed back
 * untouched. A function decides per call, on the arguments `execute` was
 * given, awaited; one that throws or rejects is read as yes. Any other
 * value, whatever it is, means every call needs approval.
 *
 * An approval is used up by the call it dispatches. The runtime calls
 * `execute` once for a call in a request: its tool step runs each call once,
 * and the gateway turns on neither step retries nor background tasks.
 *
 * A gated call is dispatched at most once. The gate keeps a record of the
 * calls it has dispatched and refuses one it has dispatched before, whatever
 * approval a later request holds for it. A call goes on the record as it is
 * dispatched, before its tool is called, and stays there whatever the tool
 * then answers. A call that is refused, and a call that needs no approval,
 * is not put there.
 *
 * Nor is a call its tool holds back instead of running (`holdsBack`): a
 * step a skill run never takes, on a leg that may not take it. Three things
 * are asked of an approved call, in this order. Whether this request
 * approved it. Whether the gate dispatched it before, which refuses it here
 * whether or not its tool would hold it now. And whether its tool will hold
 * it back, which sends it on to the tool's own answer with nothing
 * recorded. Only a call that passes all three is recorded and dispatched.
 *
 * A call refused because it is on that record is told so, in its own fixed
 * sentence (`ALREADY_DISPATCHED_CALL_MESSAGE`), as a failed call, on a leg
 * that would hold it back as on any other. Every other refusal keeps the
 * sentence for a call nobody approved: one this request holds no approval
 * for, one it declines, and one it approves without naming the run or the
 * user.
 *
 * A call the user declined in this request (`DECLINED_CALLS_KEY`) is refused
 * before anything else is asked. A per-call question is put again when a run
 * resumes, and a no must hold whatever it answers then.
 *
 * `onRefused` is told the listed name of each refused call, the rule that
 * refused it, and nothing of the call. The rule decides the sentence:
 * `already_dispatched` for a call refused because it is on the record, and
 * `not_approved` for every other refusal. An approved call that names no
 * run or no user is among those: nothing identifies it, so nothing says it
 * was dispatched before. It is required, so no caller can leave a refusal
 * untold, and a throw from it never reaches the call.
 */
export function approvedCallsOnly(
  tools: ToolsInput,
  onRefused: (toolName: string, reason: CallRefusalReason) => void
): ToolsInput {
  const held: ToolsInput = {};
  for (const [name, tool] of Object.entries(tools)) {
    const { requireApproval: approval, execute } = tool as {
      requireApproval?: unknown;
      execute?: (input: unknown, ctx?: ToolCallContext) => Promise<unknown>;
    };
    if (approval === false || approval === undefined || typeof execute !== "function") {
      held[name] = tool;
      continue;
    }
    const willHold = holdsBack.get(tool as object);
    const needsApproval = async (input: unknown): Promise<boolean> => {
      if (typeof approval !== "function") return true;
      try {
        return Boolean(await approval(input));
      } catch {
        return true;
      }
    };
    /** Tells the refusal, with the rule that refused the call, and answers
     * the call with that rule's sentence, as a failed call. */
    const refuse = (reason: CallRefusalReason) => {
      try {
        onRefused(name, reason);
      } catch {
        // Whoever listens must not be able to change the answer.
      }
      return { content: [{ type: "text", text: REFUSAL_SENTENCE[reason] }], isError: true };
    };
    held[name] = {
      ...tool,
      execute: async (input: unknown, ctx?: ToolCallContext) => {
        if (declinedInThisRequest(ctx)) return refuse("not_approved");
        if (await needsApproval(input)) {
          if (!takeApproval(ctx)) return refuse("not_approved");
          // Nothing is awaited from here to the tool. A call its tool holds
          // back is only looked up on the record: found there, it is told
          // so, and otherwise it goes on to the tool's own answer with
          // nothing recorded. Any other call is put on the record as it is
          // dispatched.
          if (willHold?.(input, ctx) === true) {
            if (alreadyDispatched(ctx)) return refuse("already_dispatched");
          } else {
            const dispatch = recordDispatch(ctx);
            if (dispatch === "dispatched-before") return refuse("already_dispatched");
            if (dispatch !== "recorded") return refuse("not_approved");
          }
        }
        return execute.call(tool, input, ctx);
      },
    } as ToolsInput[string];
  }
  return held;
}

/** Attaches the tool-schema half of the prompt-cache pair to a resolved set.
 *
 * The breakpoint goes on the LAST tool because a cache prefix is cumulative:
 * marking the final schema makes the whole tool block a cache read on every
 * later step, where marking the first would cover only that one. Tool schemas
 * are the largest invariant part of the request — ~11k tokens for a user with
 * Workspace connected — and they are re-sent on every step of a multi-step
 * turn, which is the normal shape of a playground turn.
 *
 * "Last" is well defined: the set is a plain object built in a single pass
 * above, so its key order is its insertion order, and that is the order the
 * provider serializes. The order has to be STABLE across the steps of a turn
 * for the cache to hit at all — it is, because the set is resolved once per
 * request and reused for every step of that request.
 *
 * Returns the same object it was given; the marker is the only change. */
export function applyPromptCacheBreakpoint(tools: ToolsInput): ToolsInput {
  const values = Object.values(tools) as Array<{ providerOptions?: unknown }>;
  const lastTool = values[values.length - 1];
  if (lastTool === undefined) return tools;
  lastTool.providerOptions = { ...EPHEMERAL_CACHE_OPTIONS };
  return tools;
}

/**
 * The tool set for one request: the gateway's own MCP, consumed in-process.
 *
 * No user id in the context means no tools — a request that cannot say who
 * it is gets nothing, rather than everything. The `surface: "agent"` hint
 * changes only the WORDING of scope refusals (the model gets steered to the
 * inline reconnect control it can render); the gate policy is the server's
 * own, identical for every client.
 */
/** The tools a skill run may see (SCRUM-238, SCRUM-376): the connector
 * tools its skill names, and the built-ins that declare a read for everyone.
 * The rule is `skill-run-tools.ts`. A slug that names no skill the viewer can
 * see offers the read-only built-ins alone; the run message already says
 * what happened. */
async function skillScopedTools(
  tools: McpToolDef[],
  slug: string,
  userId: string
): Promise<McpToolDef[]> {
  const skill = await getSkillBySlug(slug, userId);
  return skillRunTools(tools, new Set(skill?.tools ?? []));
}

export async function resolveUserPluginTools({
  requestContext,
}: {
  requestContext: RequestContext;
}): Promise<ToolsInput> {
  const userId = requestContext?.get(USER_ID_CONTEXT_KEY);
  if (typeof userId !== "string" || userId.length === 0) return {};

  const db = getDb();
  const skillSlug = requestContext.get(SKILL_RUN_CONTEXT_KEY);
  const skillRun = typeof skillSlug === "string";
  const server = createMcpServer(userId, db, agentPool, {
    surface: "agent",
    clientId: WEB_OAUTH_CLIENT_ID,
    // The agent's server is built in process and was given no origin; a
    // download link (SCRUM-420) has to be an absolute URL on this gateway.
    downloadBaseUrl: getEnv().GATEWAY_BASE_URL,
    // A skill run has nobody in the conversation: the tools that need a
    // person are not there for it.
    unattended: skillRun,
  });
  const client = await connectInProcess(server, { name: AGENT_CLIENT_NAME, version: "1.0.0" }, {});

  const { tools } = await client.listTools();
  // SCRUM-238 and SCRUM-376: a skill run sees the tools its skill names and
  // the built-ins that declare a read for everyone, nothing else. Neither is
  // something a skill can widen: a skill that needs a connector tool names
  // it (gws_run only when named), and no skill can name its way to a write
  // or admin built-in.
  const offered = skillRun
    ? await skillScopedTools(tools as McpToolDef[], skillSlug, userId)
    : (tools as McpToolDef[]);
  // A skill run asks the person watching it, or it refuses by rule. It asks
  // only when the chat route said a person is there, which a scheduled run
  // never does, and the approval card is switched on; the switch is read
  // here, once, and only for a run somebody is watching.
  const asksPerson = skillRun && requestContext.get(SKILL_RUN_ATTENDED_KEY) === true && skillRunApprovalCardOn();
  // Told of each call the approvals gate refused, and of the rule that
  // refused it.
  const onUnapproved = (tool: string, reason: CallRefusalReason) => void trackUnapprovedCall(userId, tool, reason);
  const wrapped = wrapMcpTools(
    offered,
    // A call that moves a file outlasts the crossing's own deadline; every
    // other call keeps the SDK's default (`crossingCallOptions`).
    (name, args) => client.callTool({ name, arguments: args }, undefined, crossingCallOptions(name, args)),
    skillRun
      ? {
          skillRun,
          asksPerson,
          // Read once here, for every call of the request. An ordinary turn
          // reads nothing.
          own: await skillRunOwnAddresses(db, userId),
          onHeld: (tool) => void trackSkillCallHeld(userId, { tool, skill: skillSlug }),
        }
      : // Not a skill run: whether this leg may take a step a skill run
        // never takes is the route's to say, and only `true` says yes. A
        // step held on a leg that may not is told under its own event.
        {
          skillRun,
          neverStepsAllowed: requestContext.get(NEVER_STEPS_ALLOWED_KEY) === true,
          onHeld: (tool) => void trackPlaygroundCallHeld(userId, tool),
        }
  );

  // Introspection tools are OURS, not a plugin's: UI actions on this user's
  // own account, no identity argument, approval DECLARED rather than
  // classified. Added after the MCP set so the prompt-cache breakpoint stays
  // on an MCP tool schema, which is the large invariant block worth caching.
  // SCRUM-366: request_connection offers only services whose plugin has
  // launched.
  const launchedServices = await offeredServiceIdsFor(db, userId);
  const introspection = buildIntrospectionTools({ db, userId, launchedServices });
  // A skill run gets only the introspection tools that declare no approval
  // (SCRUM-376): never disconnect_service.
  const skillRunSet = { ...wrapped, ...skillRunIntrospection(introspection) };
  const handed = skillRun
    ? asksPerson
      ? // A skill run that asks: a call that needs a person runs only when
        // the user approved that call in this request, as on an ordinary turn.
        approvedCallsOnly(skillRunSet, onUnapproved)
      : // A skill run that refuses by rule asks nothing, so there is nothing
        // to hold to an answer: its wrapper has already refused.
        skillRunSet
    : // Everything the model is handed on an ordinary turn, the plugin tools,
      // the built-ins and the introspection tools alike: a call that asks for
      // approval runs only when the user approved that call in this request.
      approvedCallsOnly({ ...wrapped, ...introspection }, onUnapproved);
  if (skillRun) {
    // SCRUM-255: the number the skill filter exists to reduce, written where
    // it is decided so the generation telemetry can carry it. Counted on the
    // set the model is actually handed, introspection tools included; the
    // built-in count is every name without a connector namespace.
    const names = Object.keys(handed);
    requestContext.set(SKILL_TOOL_COUNT_KEY, names.length);
    requestContext.set(
      SKILL_BUILTIN_COUNT_KEY,
      names.filter((n) => n.indexOf(NAMESPACE_SEPARATOR) === -1).length
    );
  }
  return handed;
}
