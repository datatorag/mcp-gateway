import type { Database } from "@datatorag-mcp/db";

/**
 * Per-phase timings on the /mcp connection-path events (F520).
 *
 * A long-lived client sometimes gives up connecting after 30 s, and an
 * authenticated initialize or tools/list is a few Postgres queries, none with
 * a timeout of its own, on a postgres.js pool at its defaults. This module
 * measures those phases and reports them as numbers on the events that
 * already fire; it changes nothing about what a request does.
 *
 * Timing is the global `performance.now()`.
 *
 * Rules: measuring never delays or fails a request (every read here is
 * synchronous and caught), a phase that did not run is ABSENT, never 0, and
 * nothing here ever sees a token, a hash or any request content.
 */

/** Milliseconds per phase, each set only when that phase ran. */
export type PhaseTimings = {
  bearerMs?: number;
  launchMs?: number;
  adminMs?: number;
  toolsRowsMs?: number;
  totalMs?: number;
};

export type PoolStats = { pool_size?: number; pool_idle?: number; pool_waiting?: number };

/** What the /mcp bearer gate records for the handler after it. */
export type McpRequestTiming = {
  /** performance.now() on entry to the gate: before the bearer lookup and
   * before the body is parsed. */
  start: number;
  /** The pool as this request found it, read at that entry. */
  pool: PoolStats;
  /** Set only when a bearer was looked up. */
  bearerMs?: number;
};

/** Event properties: numbers, plus the one boolean. */
export type TimingProps = Record<string, number | boolean>;

/**
 * Queries in flight on the measured paths, one count per process. On
 * globalThis because the Next bundle and the server bundle each load this
 * module (the dashboard agent's in-process MCP server lists tools from the
 * Next copy), and two counters would each see half the traffic.
 */
const IN_FLIGHT = Symbol.for("datatorag.mcp-timings.in-flight");
const slot = globalThis as unknown as Record<symbol, number | undefined>;

export function inFlightQueries(): number {
  return slot[IN_FLIGHT] ?? 0;
}

function addInFlight(n: number): void {
  slot[IN_FLIGHT] = inFlightQueries() + n;
}

/** Elapsed milliseconds, to a tenth. */
export function msSince(start: number): number {
  return Math.round((performance.now() - start) * 10) / 10;
}

/**
 * Runs one phase, records how long it took, and counts the `queries` it
 * issues as in flight meanwhile. The result and any error are passed through
 * untouched; the phase is recorded on a throw too, since it ran. A recorder
 * that throws is swallowed.
 */
export async function timed<T>(fn: () => Promise<T>, record: (ms: number) => void, queries = 1): Promise<T> {
  const start = performance.now();
  addInFlight(queries);
  try {
    return await fn();
  } finally {
    addInFlight(-queries);
    try {
      record(msSince(start));
    } catch {
      // measuring never fails a request
    }
  }
}

/**
 * The pool as postgres.js 3.4.8 lets us see it. Its client exposes no
 * connection or queue counts publicly (its queues are closure locals); the
 * only public number is `options.max`, the configured size. So:
 *
 * - `pool_size`: `options.max` off the drizzle client (`db.$client`).
 * - `pool_idle` / `pool_waiting`: derived from the count of queries in
 *   flight on the MEASURED paths (`timed` above), as `max - in_flight` and
 *   `in_flight - max`, each floored at 0. Queries on other paths (tool
 *   calls, cron, dashboard routes) are not counted, so idle is an upper
 *   bound and waiting a lower bound.
 *
 * Empty, never a throw, when the client cannot be read.
 */
export function poolStats(db: Database): PoolStats {
  try {
    const max = (db as unknown as { $client?: { options?: { max?: unknown } } }).$client?.options?.max;
    if (typeof max !== "number") return {};
    const busy = inFlightQueries();
    return { pool_size: max, pool_idle: Math.max(0, max - busy), pool_waiting: Math.max(0, busy - max) };
  } catch {
    return {};
  }
}

/** Reads the pool through a caller-supplied reader; empty when it throws. */
export function safePoolStats(read: (() => PoolStats) | undefined): PoolStats {
  if (!read) return {};
  try {
    return read() ?? {};
  } catch {
    return {};
  }
}

/** The snake_case properties for the phases that ran. */
export function timingProps(t: PhaseTimings | undefined): Record<string, number> {
  if (!t) return {};
  const out: Record<string, number> = {};
  if (t.bearerMs !== undefined) out.bearer_ms = t.bearerMs;
  if (t.launchMs !== undefined) out.launch_ms = t.launchMs;
  if (t.adminMs !== undefined) out.admin_ms = t.adminMs;
  if (t.toolsRowsMs !== undefined) out.tools_rows_ms = t.toolsRowsMs;
  if (t.totalMs !== undefined) out.total_ms = t.totalMs;
  return out;
}

/**
 * The properties for one /mcp request, with `total_ms` taken NOW: call it at
 * the moment the response is handed off (to the SDK transport, or written by
 * the gateway itself for a 401, 404 or 400). `phases` carries what the
 * handler measured after the gate (launch, admin); `totalMs` is written back
 * into it so a later event for the same request reports the same number.
 */
export function requestTimingProps(
  timing: McpRequestTiming | undefined,
  phases: PhaseTimings,
  staleSession: boolean
): TimingProps {
  if (!timing) return { stale_session: staleSession };
  phases.totalMs = msSince(timing.start);
  return {
    ...timingProps({ bearerMs: timing.bearerMs, ...phases }),
    ...timing.pool,
    stale_session: staleSession,
  };
}

/**
 * The request carried an Mcp-Session-Id the server does not hold for this
 * caller: no session under that id, or one another user initialized. The
 * same condition `classifyMcpRequest` turns into `unknown_session`, the
 * stale-id 404.
 */
export function isStaleSession(
  sessionId: string | undefined,
  held: { userId: string } | undefined,
  userId: string | null
): boolean {
  if (sessionId === undefined) return false;
  return held === undefined || held.userId !== userId;
}
