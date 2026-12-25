/**
 * What the product knows about a thread's run once the viewer is gone
 * (SCRUM-254).
 *
 * The chat route streams a run to the browser and the runtime persists the
 * messages as it goes. When the browser disconnects mid-run the run carries
 * on, and nothing used to record that it was still going or how it ended.
 * The thread reader then had no way to say "still running" or "stopped at
 * its size limit" to a user who reloads; they saw the messages that had
 * landed and no explanation.
 *
 * This is that record: one entry per thread, for the run in flight or the
 * last one that ended, updated by the chat route from the same stream events
 * it already counts and read by the thread route when it replays a thread.
 *
 * A COUNTER, NOT A LEDGER, the same doctrine as the run token accumulator:
 * process memory, bounded, and reset by a restart. A run that was in flight
 * at a restart is not reported at all, which is the same trade the token
 * counter makes. An entry also expires after RUN_REGISTRY_TTL_MS without an
 * update, so a run whose end was never recorded cannot read as running for
 * ever.
 */
import { createHash } from "node:crypto";
import { MAX_APPROVAL_ANSWERS } from "./run-ownership";

export type RunState = "running" | "completed" | "stopped" | "failed";

/** Which limit ended a stopped run: a cap, or the user's own Stop (SCRUM-258). */
export type RunLimit = "steps" | "size" | "user";

export interface RunRecord {
  runId: string;
  skill: string | null;
  cap: number;
  steps: number;
  state: RunState;
  limit?: RunLimit;
  startedAt: number;
  updatedAt: number;
}

/** Long enough for the largest run the step cap allows at the slowest step
 * time seen, with room; short enough that a lost end cannot pin a thread as
 * running past the day. */
export const RUN_REGISTRY_TTL_MS = 6 * 60 * 60 * 1000;

const MAX_TRACKED_THREADS = 1024;
const records = new Map<string, RunRecord>();

function live(threadId: string): RunRecord | undefined {
  const record = records.get(threadId);
  if (!record) return undefined;
  if (Date.now() - record.updatedAt > RUN_REGISTRY_TTL_MS) {
    records.delete(threadId);
    return undefined;
  }
  return record;
}

export function runStarted(
  threadId: string,
  run: { runId: string; skill: string | null; cap: number }
): void {
  if (!records.has(threadId) && records.size >= MAX_TRACKED_THREADS) {
    const oldest = records.keys().next().value;
    if (oldest !== undefined) records.delete(oldest);
  }
  const now = Date.now();
  records.set(threadId, {
    runId: run.runId,
    skill: run.skill,
    cap: run.cap,
    steps: 0,
    state: "running",
    startedAt: now,
    updatedAt: now,
  });
}

/** One model call started. Unknown threads are ignored rather than invented:
 * a step with no start is a record this process never made. */
export function runStep(threadId: string): void {
  const record = live(threadId);
  if (!record) return;
  record.steps += 1;
  record.updatedAt = Date.now();
}

export function runEnded(
  threadId: string,
  end: { state: "completed" | "failed" } | { state: "stopped"; limit: RunLimit }
): void {
  const record = live(threadId);
  if (!record) return;
  record.state = end.state;
  if (end.state === "stopped") record.limit = end.limit;
  else delete record.limit;
  record.updatedAt = Date.now();
}

/** The thread's run as this process last saw it, or nothing. Returned as a
 * copy so a reader cannot move the record. */
export function runStatus(threadId: string): RunRecord | undefined {
  const record = live(threadId);
  return record ? { ...record } : undefined;
}

/**
 * The skill a run was started with, from the record the chat route made when
 * it claimed the run: the slug for a skill run, null for an ordinary one.
 * Null too when this process has no record of that run on that thread (it
 * restarted, the record expired, or a later run replaced it), so a caller
 * that cannot be told treats the run as ordinary.
 */
export function skillOfRun(threadId: string, runId: string): string | null {
  const record = live(threadId);
  return record && record.runId === runId ? record.skill : null;
}

/** What this process's record says a run is. */
export type RunKind = "skill" | "ordinary" | "unknown";

/**
 * Whether a run is a skill run, an ordinary one, or one this process cannot
 * say. `skillOfRun` answers null for the last two alike; a caller that must
 * not treat a run it knows nothing of as ordinary asks this. "ordinary" is
 * said only from a record that names this run on this thread and holds no
 * skill. With no such record (a restart, an expired record, a later run on
 * the thread) the answer is "unknown".
 */
export function kindOfRun(threadId: string, runId: string): RunKind {
  const record = live(threadId);
  if (!record || record.runId !== runId) return "unknown";
  return record.skill === null ? "ordinary" : "skill";
}

/* -------------------------------------------------------------------------- */
/* Approval answers already handed to the runtime                              */
/* -------------------------------------------------------------------------- */

/** Approval ids the chat route has handed to the runtime once already. An
 * answered card can stay on the browser's page and be posted again with
 * every later answer, so the route has to tell an answer being given now
 * from one it has already handed on: an approval counts once. Same bound and
 * time to live as the run records; an id this forgets reads as not yet
 * answered.
 *
 * Keyed by a hash of the id, never the id: part of an approval id is text
 * the browser sent, and a hash makes every entry the same small size, so the
 * count bound is also a bound on memory.
 *
 * The record is one for the whole process, so each user has a share of it,
 * {@link MAX_ANSWERS_PER_USER} entries. A user at their share makes room
 * from their own oldest entry, and never from another user's; only many
 * users together fill the record, and then its oldest entry makes room. */
const answered = new Map<string, { at: number; userId: string }>();

/** Each user's keys in {@link answered}, oldest first. */
const answeredByUser = new Map<string, Set<string>>();

/** A user's share of the record: as many entries as one request may carry
 * answers. An answer marked again becomes its user's newest, so the share
 * always holds every answer on the last message of the user's latest
 * request, yes and no alike. Those are the answers of the step their page
 * is answering, and the ones the chat route must know were handed on
 * before. An answer on an earlier message is never taken, so it is never
 * marked. The share is the user's across all
 * of their runs and conversations. */
export const MAX_ANSWERS_PER_USER = MAX_APPROVAL_ANSWERS;

/** The key an approval id is kept under: its SHA-256, in hex. Sixty-four
 * characters whatever the id's length. */
export function approvalKey(approvalId: string): string {
  return createHash("sha256").update(approvalId).digest("hex");
}

/** Drops one entry from the record and from its user's share. */
function forgetAnswer(key: string | undefined): void {
  const entry = key === undefined ? undefined : answered.get(key);
  if (key === undefined || entry === undefined) return;
  answered.delete(key);
  const own = answeredByUser.get(entry.userId);
  own?.delete(key);
  if (own?.size === 0) answeredByUser.delete(entry.userId);
}

/** The room for takes over every user: the most held at once. Sized on its
 * own, apart from the record: filling it takes the room divided by a user's
 * bound ({@link MAX_ANSWERS_PER_USER}), no fewer than a thousand users each
 * at their own bound. */
export const MAX_HELD_ANSWERS = 65_536;

/** Answers a request has taken and has neither kept nor given back, by key:
 * the take that holds each, whose it is, and when it was made. Kept apart
 * from the record above, so a take makes room from no one's share, and no
 * answer a user gives makes room from a held one.
 *
 * A request holds what it took from the take until its response has ended,
 * or until the runtime fails to take the request.
 *
 * Bounded twice. A user holds no more than {@link MAX_ANSWERS_PER_USER}
 * takes at once, as many as one request may carry answers, so one user's
 * requests never fill the room. And {@link MAX_HELD_ANSWERS} are held over
 * every user. A take lives no longer than a record does, and one that
 * reaches that age ends on record (see {@link isHeld}). */
const held = new Map<string, { take: symbol; at: number; userId: string }>();

/** Each user's keys in {@link held}. A key is here exactly while it is
 * there: {@link hold} and {@link release} are the only functions that put a
 * key in either or take one out, and each does both. */
const heldByUser = new Map<string, Set<string>>();

/** Holds a key for a user, under a new take. */
function hold(key: string, userId: string): symbol {
  const take = Symbol("take");
  held.set(key, { take, at: Date.now(), userId });
  heldByUser.set(userId, (heldByUser.get(userId) ?? new Set<string>()).add(key));
  return take;
}

/** Ends the hold on a key, and gives its user the place back. */
function release(key: string): void {
  const entry = held.get(key);
  if (!entry) return;
  held.delete(key);
  const own = heldByUser.get(entry.userId);
  own?.delete(key);
  if (own?.size === 0) heldByUser.delete(entry.userId);
}

/** Whether a request holds a take on this key now.
 *
 * A hold past its time to live ends here, and its answer goes on record
 * for the user who took it. A hold is given back only by a request the
 * runtime was never handed, and a hold given back is gone from that moment.
 * So a hold still here past its time belongs to a request the runtime was
 * handed, and its answer was handed on with it: it is never read as new. */
function isHeld(key: string): boolean {
  const entry = held.get(key);
  if (!entry) return false;
  if (Date.now() - entry.at > RUN_REGISTRY_TTL_MS) {
    release(key);
    mark(key, entry.userId);
    return false;
  }
  return true;
}

/** Whether a count of holds is at its bound once the holds among `keys`
 * that have outlived their time are ended. Nothing is looked at while the
 * count is under the bound. `keys` are oldest first, as the holds were
 * made, so the ones that have outlived their time come first, and the look
 * stops at the first that has not. */
function atBound(count: () => number, bound: number, keys: () => Iterable<string>): boolean {
  if (count() < bound) return false;
  for (const key of keys()) {
    if (isHeld(key)) break;
  }
  return count() >= bound;
}

/** One request's take of one approval answer. Each of the two ends it, and
 * does something only while this take still holds the answer: once it is
 * kept, or given back and taken by another request, both do nothing. So a
 * request never keeps or gives back what another holds. */
export interface ApprovalTake {
  /** The runtime was handed the request, and the request's response has
   * ended: the answer is marked as answered, for the user who took it. */
  keep(): void;
  /** The runtime was never handed the request: the answer is free again,
   * and counts the next time it is posted. */
  giveBack(): void;
}

/**
 * Why an answer was given no take.
 *
 * - `on-record`: an earlier request handed it to the runtime, and the record
 *   says so.
 * - `held`: a request holds a take on it now, and will keep it or give it
 *   back.
 * - `user-full`: the user holds {@link MAX_ANSWERS_PER_USER} takes, and is
 *   given no more until one of them ends.
 * - `full`: {@link MAX_HELD_ANSWERS} takes are held, and no more are given.
 *
 * Only the first says the answer was handed on. An answer refused for any
 * of the others is in no record, and nothing may put it there but a request
 * that takes it.
 */
export type NoTake = "on-record" | "held" | "user-full" | "full";

/** What {@link takeApproval} answers: the take, or why there is none. */
export type TakeOutcome = { take: ApprovalTake } | { take: null; why: NoTake };

/**
 * Takes an approval answer for the first request that carries it, on behalf
 * of the user whose request it is.
 *
 * The check and the take are one step, with nothing between them: of any
 * number of requests carrying the same answer, one is handed the take, and
 * every other is told why it has none. So an answer is acted on by one
 * request.
 *
 * The request that took it either hands it to the runtime, holds it until
 * its response has ended, and then keeps it, or never reaches the runtime
 * and gives it back.
 *
 * A user at their bound is given no further take, and takes no room from
 * another user. An answer given no take is left as it was: nothing is marked
 * and nothing is held for it here.
 */
export function takeApproval(approvalId: string, userId: string): TakeOutcome {
  const key = approvalKey(approvalId);
  if (isHeld(key)) return { take: null, why: "held" };
  if (onRecord(key)) return { take: null, why: "on-record" };
  const own = () => heldByUser.get(userId) ?? [];
  if (atBound(() => heldByUser.get(userId)?.size ?? 0, MAX_ANSWERS_PER_USER, own)) return { take: null, why: "user-full" };
  if (atBound(() => held.size, MAX_HELD_ANSWERS, () => held.keys())) return { take: null, why: "full" };
  const take = hold(key, userId);
  /** Ends this take, and says whether it was still the one holding. */
  const end = () => {
    if (held.get(key)?.take !== take) return false;
    release(key);
    return true;
  };
  return {
    take: {
      keep() {
        if (end()) mark(key, userId);
      },
      giveBack() {
        end();
      },
    },
  };
}

/** Puts a key in the record as its user's newest answer, making room from
 * that user's own oldest when their share is full. */
function mark(key: string, userId: string): void {
  forgetAnswer(key);
  const own = answeredByUser.get(userId) ?? new Set<string>();
  if (own.size >= MAX_ANSWERS_PER_USER) forgetAnswer(own.values().next().value);
  else if (answered.size >= MAX_TRACKED_THREADS) forgetAnswer(answered.keys().next().value);
  answered.set(key, { at: Date.now(), userId });
  answeredByUser.set(userId, own.add(key));
}

/** Marks an approval id as answered, for the user whose answer it is. One a
 * request holds a take on is left to that request, which keeps it or gives
 * it back. */
export function approvalAnswered(approvalId: string, userId: string): void {
  const key = approvalKey(approvalId);
  if (isHeld(key)) return;
  mark(key, userId);
}

/** Whether a key is in the record of answers handed on. */
function onRecord(key: string): boolean {
  const entry = answered.get(key);
  if (!entry) return false;
  if (Date.now() - entry.at > RUN_REGISTRY_TTL_MS) {
    forgetAnswer(key);
    return false;
  }
  return true;
}

/** Whether an approval id was marked as answered, or is held by a request
 * that has neither kept it nor given it back. */
export function wasApprovalAnswered(approvalId: string): boolean {
  const key = approvalKey(approvalId);
  return isHeld(key) || onRecord(key);
}

/* -------------------------------------------------------------------------- */
/* Answer requests in flight                                                   */
/* -------------------------------------------------------------------------- */

/** How many requests that answer an approval card one user may have in
 * flight at once. An answer continues a run that was already counted, so it
 * claims nothing from the run allowance; this is its own bound.
 *
 * A place lasts the whole response to the answer: from the take until the
 * run that the approved card let go on has ended its response. So the bound
 * is the number of conversations of one user that can each be running after
 * an approved card, and four of them can. A person answers one card at a
 * time in a conversation, so one conversation holds one place.
 *
 * The count is this process's memory, so the bound is for each process: it
 * is one bound for a user only while one process serves the route. */
export const MAX_ANSWER_REQUESTS_IN_FLIGHT = 4;

/** Each user's answer requests in flight: a place for each, and when it was
 * taken. A user is here only while they hold a place. */
const answering = new Map<string, Map<symbol, number>>();

/**
 * Takes one of the user's places for an answer request. Hands back the call
 * that gives the place up, which is safe to make more than once, or null
 * when every place is taken. A place held longer than any record here lives
 * is treated as given up.
 */
export function answerRequestStarted(userId: string): (() => void) | null {
  const now = Date.now();
  const places = answering.get(userId) ?? new Map<symbol, number>();
  for (const [place, takenAt] of places) {
    if (now - takenAt > RUN_REGISTRY_TTL_MS) places.delete(place);
  }
  if (places.size >= MAX_ANSWER_REQUESTS_IN_FLIGHT) return null;
  const place = Symbol("answer request");
  places.set(place, now);
  answering.set(userId, places);
  return () => {
    places.delete(place);
    if (places.size === 0 && answering.get(userId) === places) answering.delete(userId);
  };
}

/* -------------------------------------------------------------------------- */
/* Gated calls the tool gate has dispatched                                    */
/* -------------------------------------------------------------------------- */

/** The gated calls the tool gate has dispatched, by key, each with the user
 * it was dispatched for. A gated call is dispatched at most once: the gate
 * writes a call here as it dispatches it, and refuses one it finds here
 * (`approvedCallsOnly` in `mastra/mcp/client.ts`).
 *
 * A call is the run it belongs to and its id in that run. It is kept under
 * a hash of the two, never the text: every entry is the same small size, so
 * the count bound is also a bound on memory.
 *
 * An entry is written only for a call the user approved and the gate then
 * dispatched, so every entry stands for a call that ran for its user. A
 * call that is refused, declined, or asks for no approval writes nothing.
 *
 * An entry has no time to live. An approval can be verified for as long as
 * this process lives (the key in `run-ownership.ts` is the process's own),
 * so an entry is kept for as long, and the record ends with the process, as
 * that key does.
 *
 * Bounded twice, by count. Each user has a share of
 * {@link MAX_DISPATCHED_PER_USER} entries, and the record holds
 * {@link MAX_DISPATCHED_CALLS} over every user. A user at either bound
 * makes room from their own oldest entry. Only a user who has no entry
 * makes room from the record's oldest, and only when the record is full. */
const dispatched = new Map<string, string>();

/** Each user's keys in {@link dispatched}, oldest first. */
const dispatchedByUser = new Map<string, Set<string>>();

/** A user's share of the record of dispatched calls. An entry is written
 * for a card the person approved and a call that then ran, and a person approves one
 * card at a time, at most {@link MAX_APPROVAL_ANSWERS} in a step. The share
 * holds sixteen such steps, each at its most. It is the user's across all
 * of their runs and conversations. */
export const MAX_DISPATCHED_PER_USER = 1024;

/** The room for dispatched calls over every user. Filling it takes the room
 * divided by a user's share, no fewer than sixty-four users each at their
 * own share. */
export const MAX_DISPATCHED_CALLS = 65_536;

/** The key a dispatched call is kept under: the SHA-256, in hex, of its run
 * and its id together. The two are joined so that no other pair gives the
 * same text. */
function dispatchKey(runId: string, callId: string): string {
  return createHash("sha256").update(JSON.stringify([runId, callId])).digest("hex");
}

/** Drops one entry from the record of dispatched calls and from its user's
 * share. */
function forgetDispatch(key: string | undefined): void {
  const userId = key === undefined ? undefined : dispatched.get(key);
  if (key === undefined || userId === undefined) return;
  dispatched.delete(key);
  const own = dispatchedByUser.get(userId);
  own?.delete(key);
  if (own?.size === 0) dispatchedByUser.delete(userId);
}

/**
 * What {@link dispatchOnce} answers.
 *
 * - `recorded`: the call is on record from now, and may be dispatched.
 * - `dispatched-before`: the call was on record already, and must not be
 *   dispatched.
 * - `unidentified`: nothing says which call it is. Nothing is recorded, and
 *   the call must not be dispatched.
 *
 * Only the second says the call was dispatched.
 */
export type DispatchOutcome = "recorded" | "dispatched-before" | "unidentified";

/**
 * Records a gated call as dispatched for a user, unless it was dispatched
 * before, and says which of the two it was.
 *
 * The check and the write are one step, with nothing between them: of any
 * number of dispatches of the same call, one is told `recorded`.
 *
 * `runIds` are the runs the call was approved under. A request names one
 * for a call. When it names more, the gate cannot tell which run's call it
 * is dispatching, so the call is on record if it is under any of them, and
 * is recorded under each. A call with no user, no id, or no run is no call
 * that can be told from another: it is `unidentified`, whatever the record
 * holds, and nothing is recorded.
 */
export function dispatchOnce(userId: string, runIds: Iterable<unknown>, callId: string): DispatchOutcome {
  if (userId === "" || callId === "") return "unidentified";
  const keys: string[] = [];
  for (const runId of runIds) {
    if (typeof runId !== "string" || runId === "") return "unidentified";
    keys.push(dispatchKey(runId, callId));
  }
  if (keys.length === 0) return "unidentified";
  if (keys.some((key) => dispatched.has(key))) return "dispatched-before";
  for (const key of keys) {
    const own = dispatchedByUser.get(userId) ?? new Set<string>();
    const full = dispatched.size >= MAX_DISPATCHED_CALLS;
    if (own.size >= MAX_DISPATCHED_PER_USER || (full && own.size > 0)) forgetDispatch(own.values().next().value);
    else if (full) forgetDispatch(dispatched.keys().next().value);
    dispatched.set(key, userId);
    dispatchedByUser.set(userId, own.add(key));
  }
  return "recorded";
}

/**
 * Whether a gated call is on the record of dispatched calls, under any of
 * the runs it is named under. A read: nothing is recorded.
 *
 * It is for a call that is not being dispatched now, because its tool holds
 * it back: such a call is not put on the record, and one that is there
 * already is still told so. A call with no id or no run, or with a run that
 * is no run id, is no call that can be told from another, and is on no
 * record.
 */
export function dispatchedBefore(runIds: Iterable<unknown>, callId: string): boolean {
  if (callId === "") return false;
  let found = false;
  for (const runId of runIds) {
    if (typeof runId !== "string" || runId === "") return false;
    found ||= dispatched.has(dispatchKey(runId, callId));
  }
  return found;
}

/* -------------------------------------------------------------------------- */
/* The user's Stop (SCRUM-258)                                                 */
/* -------------------------------------------------------------------------- */

/** Stop requests, keyed by run id: the stop endpoint writes one for the
 * run's owner, and the agent's step processor reads it before each model
 * call. Same bound and time to live as the run records. */
const stops = new Map<string, number>();

export function requestStop(runId: string): void {
  if (!stops.has(runId) && stops.size >= MAX_TRACKED_THREADS) {
    const oldest = stops.keys().next().value;
    if (oldest !== undefined) stops.delete(oldest);
  }
  stops.set(runId, Date.now());
}

export function stopRequested(runId: string): boolean {
  const at = stops.get(runId);
  if (at === undefined) return false;
  if (Date.now() - at > RUN_REGISTRY_TTL_MS) {
    stops.delete(runId);
    return false;
  }
  return true;
}

/** Test seam: the registry is process state, and tests must not leak runs
 * into each other. */
export function resetRunRegistry(): void {
  records.clear();
  stops.clear();
  answered.clear();
  answeredByUser.clear();
  held.clear();
  heldByUser.clear();
  answering.clear();
  dispatched.clear();
  dispatchedByUser.clear();
}
