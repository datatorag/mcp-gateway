import { AsyncLocalStorage } from "node:async_hooks";
import type { TestCase, CaseContext } from "./types";
import { pluginFailureOf } from "../usage/classify";
import { classifyWrite } from "../playground/tools";

/**
 * Running cases (SCRUM-303): one case, then many, with the rules that stop a
 * suite lying about what it proved.
 *
 * The three that matter, and why each is here rather than left to a case:
 *
 * - CLEANUP RUNS WHETHER OR NOT THE BODY DID. A case that fails halfway has
 *   already created things, and it is exactly the failing run whose mess
 *   nobody is watching. So undos are registered as they go and run in
 *   reverse once the body is done, whether it passed, threw or timed out.
 * - A TIMEOUT IS A RESULT, not a hang. A case that never returns would
 *   otherwise take the whole run's ceiling with it and report nothing. Its
 *   body cannot be killed, so it is stopped at the context instead: nothing
 *   it asks for after its deadline is sent.
 * - A RETRY IS FOR TRANSPORT, NEVER FOR AN ASSERTION. Retrying a failed
 *   assertion until it passes is how a suite stops meaning anything. And
 *   never for a case that has written: the write may have landed.
 */

export type CaseStatus = "pass" | "fail" | "skip";
export type CaseCleanup = "clean" | "none_needed" | "leaked";

export type CaseOutcome = {
  caseId: string;
  status: CaseStatus;
  cleanup: CaseCleanup;
  durationMs: number;
  evidence: string[];
};

export const DEFAULT_CASE_TIMEOUT_MS = 60_000;
export const UNDO_TIMEOUT_MS = 20_000;
/** How long a timed-out body has to answer for the call it had in flight, so
 * that what that call made can still be registered and undone. */
export const STOP_GRACE_MS = 10_000;
export const RUN_CEILING_MS = 20 * 60_000;
export const POOL_SIZE = 4;

export type Clock = {
  now(): number;
  sleep(ms: number): Promise<void>;
};

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** What one attempt at a case has done, as far as a retry needs to know. */
export type Attempt = {
  /** It sent something that may have changed something. */
  wrote: boolean;
  /** Its latest tool call's answer; undefined when that call threw. */
  lastResult?: unknown;
  /** What its latest failed request threw, as opposed to answered. */
  transportError?: unknown;
};

/** A transient upstream failure, the only thing worth one retry. An
 * assertion failure is never transient, and neither is a refusal. */
export function isTransient(err: unknown, attempt: Attempt): boolean {
  // Running the case again would make a second one of whatever it wrote.
  if (attempt.wrote) return false;
  const message = describe(err);
  if (/assert|expected|refused|send refused/i.test(message)) return false;
  // The gateway answers a thrown transport failure with the generic sentence,
  // so its words no longer say what happened; the failure marker on the
  // case's last answer does.
  const kind = pluginFailureOf(attempt.lastResult)?.kind;
  if (kind === "unreachable" || kind === "transient") return true;
  // Words count only in an error the transport itself threw. A case quotes a
  // tool's answer in its own errors, and any answer can hold "503".
  if (attempt.transportError === undefined || err !== attempt.transportError) return false;
  return /ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|\b5\d\d\b|temporarily|rate.?limit/i.test(
    message
  );
}

export class CaseTimeout extends Error {}

async function withTimeout<T>(what: string, ms: number, work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CaseTimeout(`${what} exceeded ${ms} ms`)), ms);
        // Never hold the process open for a timer that is only a deadline.
        (timer as unknown as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** `until`: the one way a case waits. A poll with a stated budget, never a
 * sleep, because a sleep encodes a guess about someone else's latency and
 * fails on the day it is wrong. `signal` ends the wait where it stands. */
export function createUntil(clock: Clock, signal?: AbortSignal) {
  return async function until<T>(
    what: string,
    probe: () => Promise<T | undefined>,
    opts?: { everyMs?: number; forMs?: number }
  ): Promise<T> {
    const everyMs = opts?.everyMs ?? 2_000;
    const forMs = opts?.forMs ?? 60_000;
    const deadline = clock.now() + forMs;
    let attempts = 0;
    const stopped = new Promise<never>((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    // It may reject while no sleep is racing it; the check below reports it.
    stopped.catch(() => {});
    for (;;) {
      signal?.throwIfAborted();
      attempts += 1;
      const value = await probe();
      if (value !== undefined) return value;
      if (clock.now() >= deadline) {
        throw new Error(`waited ${forMs} ms over ${attempts} attempts for ${what}, and it did not happen`);
      }
      await Promise.race([clock.sleep(everyMs), stopped]);
    }
  };
}

/** A run-and-case stamp. Exported because the trash helper has to recognise
 * this run's own mail, and two copies of this formula would be two chances
 * for a cleanup to stop recognising what it created. */
export function stampFor(runId: string, caseId: string): string {
  return `${runId.slice(0, 8)}-${caseId}`;
}

/** Set while a case's undos run. They are closures over the body's own
 * context, so this is what tells an undo's call from one made by a body that
 * is still going after its deadline. */
const undoing = new AsyncLocalStorage<true>();

export type ContextParts = Omit<CaseContext, "defer" | "evidence" | "until" | "runId" | "stamp">;

/**
 * One case, with its cleanup. `makeParts` builds the half of the context
 * that talks to the outside (call, rpc, http, fixture, from, share), so this
 * function stays testable with no gateway at all.
 */
export async function runOneCase(
  testCase: TestCase,
  opts: {
    runId: string;
    makeParts: (caseId: string) => ContextParts;
    clock?: Clock;
    graceMs?: number;
  }
): Promise<CaseOutcome> {
  const clock = opts.clock ?? realClock;
  const started = clock.now();
  const evidence: string[] = [];
  const undos: { label: string; undo: () => Promise<void> }[] = [];

  const parts = opts.makeParts(testCase.id);
  const timeoutMs = testCase.timeoutMs ?? DEFAULT_CASE_TIMEOUT_MS;
  const graceMs = opts.graceMs ?? STOP_GRACE_MS;
  let abandoned = false;

  /** One run of the body, over a context that stops working at its deadline.
   * Returns what it threw, if it did, and whether that is worth a retry. */
  const attemptBody = async (what: string): Promise<{ err: unknown; transient: boolean } | undefined> => {
    const attempt: Attempt = { wrote: false };
    const deadline = new AbortController();

    /** Every request a case makes goes through here. */
    const send = async <T>(writes: boolean, request: () => Promise<T>): Promise<T> => {
      if (!undoing.getStore()) deadline.signal.throwIfAborted();
      attempt.wrote ||= writes;
      try {
        return await request();
      } catch (err) {
        attempt.transportError = err;
        throw err;
      }
    };
    const untilStopped = createUntil(clock, deadline.signal);
    const untilInUndo = createUntil(clock);

    const ctx: CaseContext = {
      ...parts,
      call: async (...args) => {
        attempt.lastResult = undefined;
        // The agent's write gate's classification, which calls a tool nobody
        // classified a write.
        const result = await send(classifyWrite(args[0]), () => parts.call(...args));
        attempt.lastResult = result;
        return result;
      },
      rpc: (...args) => send(false, () => parts.rpc(...args)),
      http: (path, init) =>
        send(!/^(GET|HEAD)$/i.test(init?.method ?? "GET"), () => parts.http(path, init)),
      /* The note for a message there was nothing to trash, written here so no
       * caller has to remember it. A failed trash throws, and the undo that
       * called it is recorded as leaked like any other. */
      trashOwnMessage: async (messageId, trashOpts) => {
        const outcome = await send(true, () => parts.trashOwnMessage(messageId, trashOpts));
        if (outcome !== "trashed") {
          evidence.push(`cleanup: the message was ${outcome === "already_gone" ? "already gone" : "already in Trash"}`);
        }
        return outcome;
      },
      runId: opts.runId,
      stamp: stampFor(opts.runId, testCase.id),
      defer: (label, undo) => {
        // Still taken in the grace period: that is when the call in flight at
        // the deadline answers, and what it made has to be undone. Refused
        // once the undos have started, when this one would never run.
        if (abandoned) throw new Error(`${what} is over, so the undo for ${label} was not registered`);
        undos.push({ label, undo });
      },
      evidence: (line) => {
        evidence.push(line);
      },
      until: (...args) => (undoing.getStore() ? untilInUndo(...args) : untilStopped(...args)),
    };

    let body: Promise<void> | undefined;
    try {
      await withTimeout(what, timeoutMs, () => (body = testCase.run(ctx)));
      return undefined;
    } catch (err) {
      if (!(err instanceof CaseTimeout)) return { err, transient: isTransient(err, attempt) };
      deadline.abort(new Error(`${what} is past its deadline, so nothing more is sent for it`));
      const settled = Promise.resolve(body).then(() => {}, () => {});
      await withTimeout(what, graceMs, () => settled).catch(() => {
        abandoned = true;
      });
      return { err, transient: false };
    }
  };

  let failure = await attemptBody(`case ${testCase.id}`);
  if (failure?.transient) {
    evidence.push(`first attempt failed transiently (${describe(failure.err)}); retried once`);
    failure = await attemptBody(`case ${testCase.id} retry`);
  }
  const status: CaseStatus = failure ? "fail" : "pass";
  if (failure) evidence.push(describe(failure.err));

  // Reverse order: the last thing created is the first thing undone, which
  // is the only order that works when one artifact lives inside another.
  let cleanup: CaseCleanup = undos.length === 0 ? "none_needed" : "clean";
  for (const { label, undo } of [...undos].reverse()) {
    try {
      await withTimeout(`undo ${label}`, UNDO_TIMEOUT_MS, () => undoing.run(true, undo));
    } catch (err) {
      // One failing undo must not stop the next: the rest of the mess is
      // still worth clearing, and every failure is worth naming.
      cleanup = "leaked";
      evidence.push(`cleanup failed for ${label}: ${describe(err)}`);
    }
  }

  if (abandoned) {
    // Whatever its last call made after this has no undo.
    cleanup = "leaked";
    evidence.push(`the body was still running ${graceMs} ms after its deadline, so its last call may have left something`);
  }

  return {
    caseId: testCase.id,
    status,
    cleanup,
    durationMs: clock.now() - started,
    // A copy: an abandoned body can still write to the original.
    evidence: [...evidence],
  };
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Cases in an order that respects `needs`, with anything unreachable named.
 * A cycle is a bug in the suite, not a runtime condition, so it is reported
 * rather than broken arbitrarily.
 */
export function orderByNeeds(cases: readonly TestCase[]): {
  order: TestCase[];
  unresolved: { caseId: string; reason: string }[];
} {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const order: TestCase[] = [];
  const placed = new Set<string>();
  const unresolved: { caseId: string; reason: string }[] = [];

  let progressed = true;
  let remaining = [...cases];
  while (progressed && remaining.length > 0) {
    progressed = false;
    const next: TestCase[] = [];
    for (const c of remaining) {
      const needs = c.needs ?? [];
      const missing = needs.filter((n) => !byId.has(n));
      if (missing.length > 0) {
        unresolved.push({ caseId: c.id, reason: `needs ${missing.join(", ")}, which is not in this run` });
        placed.add(c.id);
        progressed = true;
        continue;
      }
      if (needs.every((n) => placed.has(n))) {
        order.push(c);
        placed.add(c.id);
        progressed = true;
      } else {
        next.push(c);
      }
    }
    remaining = next;
  }

  for (const c of remaining) {
    unresolved.push({ caseId: c.id, reason: "its needs form a cycle" });
  }
  return { order, unresolved };
}
