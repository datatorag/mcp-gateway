/**
 * The bounds on a locked token refresh (`refreshRotatingToken` in
 * `service-token.ts`). A locked refresh holds a database connection while it
 * waits on a provider, and the pool it takes that connection from serves
 * every request, so how many may run and how long each may wait are fixed
 * here. In a module of their own so a test can shorten the waits.
 */

/** How many locked refreshes may be in progress at once in this process,
 * across every connection and provider. Each holds one database connection
 * for as long as its provider takes, so this is the most connections locked
 * refreshes hold at once, out of the process's pools (ten connections each,
 * the driver's default). */
export const MAX_REFRESH_FLIGHTS = 4;

/** How many of those places one provider may hold at once. One fewer than
 * all of them, so one place always stays available to the other providers:
 * a provider whose token endpoint hangs keeps its own refreshes waiting,
 * and not theirs. */
export const MAX_REFRESH_FLIGHTS_PER_PROVIDER = MAX_REFRESH_FLIGHTS - 1;

/** How long a refresh waits, in memory and holding no database connection,
 * for one of those places before it gives up without asking the provider. */
export const REFRESH_SLOT_WAIT_MS = 15_000;

/** How long a refresh waits for its row lock. In one process a connection
 * has one refresh at a time, so the wait is for another process (two overlap
 * during a deploy) or another writer of the row. A little above the bound on
 * the provider call, so a refresh in another process can finish first. */
export const REFRESH_LOCK_TIMEOUT_MS = 12_000;
