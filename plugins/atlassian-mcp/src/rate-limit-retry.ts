/** Retrying Atlassian's rate-limit refusals inside one call.
 *
 * The rule is notion-mcp's (`plugins/notion-mcp/src/rate-limit-retry.ts`),
 * copied because the plugins import nothing from each other. What differs is
 * how a read is recognised.
 *
 * WHAT IS RETRIED. Atlassian refuses for rate with 429, an answer that says
 * the request did not run. A 5xx or a dropped connection is never retried
 * here: a retry that papers over those is how a broken integration looks
 * healthy. Every retry is logged.
 *
 * GETS ONLY. Everything else is sent once and its refusal goes back with
 * Atlassian's wait in words. That includes the one read that is a POST, the
 * JQL search.
 *
 * SHORT WAITS ONLY. A wait longer than a request may add is not taken at all,
 * because waiting less than asked only earns the same refusal.
 */

/** Times one request is sent, the first included. */
export const MAX_ATTEMPTS = 3;
/** The ceiling of the first wait; it doubles with each further attempt. */
export const BASE_WAIT_MS = 1_000;
/** The most waiting one request may add, all its retries together. */
export const MAX_ADDED_WAIT_MS = 8_000;

/** The wait and the randomness, in one object so a test can replace them. */
export const retryClock = {
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
  random: (): number => Math.random(),
};

/** Is this answer Atlassian's refusal for rate? */
export function isRateLimited(status: number): boolean {
  return status === 429;
}

/** The one date form HTTP still sends: `Fri, 02 Oct 2026 12:00:02 GMT`. */
const HTTP_DATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** Retry-After in milliseconds: whole delta-seconds, or an HTTP date still
 * ahead of now. Undefined for anything else.
 *
 * The date form is matched before it is parsed. `Date.parse` reads far more
 * than HTTP dates: "1.5" and "-5" both parse, to dates in 2001, and a value
 * read that way comes out as a wait of zero, which is a retry with no
 * backoff. A date already in the past is treated the same way. */
export function retryAfterMs(header: string | null, now: number = Date.now()): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  if (!HTTP_DATE.test(trimmed)) return undefined;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) || at <= now ? undefined : at - now;
}

/** How long to wait before the request after attempt number `attempt`, or
 * null when the request should stop retrying.
 *
 * Atlassian's own Retry-After wins when it sends one a reader can trust. If that
 * is longer than this request has left to add, there is no retry. Otherwise, and
 * for a header that is absent or unreadable, the wait is drawn uniformly from
 * zero to a ceiling that doubles per attempt (full jitter). */
export function retryWaitMs(
  attempt: number,
  retryAfter: string | null,
  waitedMs: number,
  random: () => number = retryClock.random,
  now: number = Date.now()
): number | null {
  const left = MAX_ADDED_WAIT_MS - waitedMs;
  const asked = retryAfterMs(retryAfter, now);
  if (asked !== undefined) return asked <= left ? asked : null;
  if (left <= 0) return null;
  const ceiling = BASE_WAIT_MS * 2 ** (attempt - 1);
  return Math.min(Math.floor(random() * ceiling), left);
}
