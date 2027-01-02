import { createHash, randomBytes } from "node:crypto";

/**
 * Calls that wait for the user's yes ("Ask me first").
 *
 * In memory only: nothing of a held call is written to the database, a disk,
 * or a log. A record lives ten minutes, and a restart drops them all, so the
 * user is asked again and nothing is sent.
 *
 * A yes is for ONE call: the same user, tool, connected account, and exact
 * arguments, once. Anything different is another call and waits on its own.
 *
 * The link is not the permission. Whoever holds it still has to be signed in
 * as the user to answer (`approve-route.ts`), because the agent holds it too.
 */
export const HELD_CALL_TTL_MS = 10 * 60 * 1000;
/** Calls one user can have waiting. Past it a new one is refused, so an agent
 * in a loop can neither fill the memory nor push out a call the user is
 * reading. */
export const MAX_HELD_PER_USER = 20;

/** One thing the page shows about a call, as text. */
export type HeldLine = { label: string; value: string };
/** What the page shows. */
export type HeldView = { tool: string; account: string | null; client: string | null; lines: HeldLine[] };

type State = "waiting" | "approved" | "denied";
type HeldCall = { token: string; userId: string; key: string; view: HeldView; state: State; expiresAt: number };

/** On `globalThis`, like the download links: the server bundle and the app
 * bundle each load this file, and signing out happens in both. */
type Store = { byToken: Map<string, HeldCall>; sweeper?: ReturnType<typeof setInterval> };
const STORE = Symbol.for("datatorag.held-calls.store");
const store: Store = ((globalThis as Record<symbol, unknown>)[STORE] as Store | undefined) ??
  ((globalThis as Record<symbol, unknown>)[STORE] = { byToken: new Map() } satisfies Store);
const { byToken } = store;

function sweep(now: number): void {
  for (const call of byToken.values()) if (now >= call.expiresAt) byToken.delete(call.token);
}
if (!store.sweeper) {
  store.sweeper = setInterval(() => sweep(Date.now()), 60_000);
  store.sweeper.unref?.();
}

/** A value with every object's keys in one order, so the same arguments
 * written in another order are the same call. */
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (typeof value !== "object" || value === null) return value;
  // Entries, not an object: a key such as `__proto__` stays a key.
  return { entries: Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, ordered(v)]) };
}

/** What makes two calls the same one. `binding` is anything the arguments
 * only point at that the yes depends on, such as a draft's contents. */
export function heldCallKey(call: { userId: string; tool: string; account: string | null; args: unknown; binding: string | null }): string {
  return createHash("sha256")
    .update(JSON.stringify([call.userId, call.tool, call.account, call.binding, ordered(call.args)]))
    .digest("hex");
}

export type Asked = { kind: "go" } | { kind: "waiting" | "denied"; token: string } | { kind: "full" };

/**
 * A call that waits has arrived. An approved one goes, and its yes is spent
 * here, before the call is sent: a call that fails may still have landed, so
 * it is asked about again. The same call arriving again while it waits gets
 * the same link.
 */
export function askOrGo(call: { userId: string; key: string; view: () => HeldView }, now = Date.now()): Asked {
  sweep(now);
  const mine = [...byToken.values()].filter((held) => held.userId === call.userId);
  const same = mine.find((held) => held.key === call.key);
  if (same?.state === "approved") {
    byToken.delete(same.token);
    return { kind: "go" };
  }
  if (same) return { kind: same.state === "denied" ? "denied" : "waiting", token: same.token };
  if (mine.filter((held) => held.state === "waiting").length >= MAX_HELD_PER_USER) return { kind: "full" };
  const token = randomBytes(32).toString("base64url");
  byToken.set(token, { token, userId: call.userId, key: call.key, view: call.view(), state: "waiting", expiresAt: now + HELD_CALL_TTL_MS });
  return { kind: "waiting", token };
}

/** The shape of a token in a URL. */
export const HELD_CALL_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The call, for its own user, if it still waits. */
export function waitingCall(token: string, userId: string, now = Date.now()): HeldView | null {
  sweep(now);
  const call = byToken.get(token);
  return call && call.userId === userId && call.state === "waiting" ? call.view : null;
}

/** The user's answer. Null when the call does not wait, for this user, any
 * more. A yes is good for ten minutes from now. */
export function answerHeldCall(token: string, userId: string, yes: boolean, now = Date.now()): HeldView | null {
  const view = waitingCall(token, userId, now);
  const call = view && byToken.get(token);
  if (!call) return null;
  call.state = yes ? "approved" : "denied";
  call.expiresAt = now + HELD_CALL_TTL_MS;
  const shown = call.view;
  // Answered: what the call held is not kept any longer than it is needed.
  call.view = { ...shown, lines: [] };
  return shown;
}

/** Signing out, or ending a client's access, takes the user's held calls with
 * it, the approved ones too. */
export function dropHeldCallsForUser(userId: string): void {
  for (const call of byToken.values()) if (call.userId === userId) byToken.delete(call.token);
}

/** Forgets everything, as a restart does. For tests. */
export function resetHeldCalls(): void {
  byToken.clear();
}
