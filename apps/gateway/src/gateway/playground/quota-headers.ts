/** Where the playground turn quota is told to the client.
 *
 * Response headers, and specifically NOT a stream part or the `finish`
 * payload. A turn that suspends on an approval ends at the approval request
 * and emits no `finish` at all, so anything carried there would go missing on
 * exactly the turns where a user is most likely to run out. Headers are
 * written before the first chunk, on every turn, suspended or not.
 *
 * Named here once and imported by both ends — the route that writes them and
 * the chat client that reads them. `Headers.get` is case-insensitive, so this
 * one spelling serves both directions; a second copy could drift silently,
 * since a header that is never found simply reads as "no quota reported".
 */
export const RUNS_REMAINING_HEADER = "X-Playground-Runs-Remaining";
export const RUNS_CAP_HEADER = "X-Playground-Runs-Cap";

/** Which stored thread this turn landed in (SCRUM-78).
 *
 * The client cannot compute it: a NEW conversation's thread id is derived
 * server-side as a one-way hash of the session user and the client id, and
 * the inline Connect control needs the real id to compose the `?next=` path
 * that brings the OAuth round trip back into this exact thread. Only ever
 * tells a user the id of a thread they themselves just wrote to, which the
 * thread-list API already hands them. Same header-not-stream-part reasoning
 * as the quota pair above. */
export const THREAD_ID_HEADER = "X-Playground-Thread-Id";

/** Which run this turn is (SCRUM-258), so the client's Stop can name it.
 * The id carries its owner in an HMAC the stop endpoint verifies, so
 * telling the user their own run id gives nobody a handle on anyone
 * else's. Same header-not-stream-part reasoning as the thread id. */
export const RUN_ID_HEADER = "X-Playground-Run-Id";

/** The error a request is answered with when it answers a card and every
 * answer in it was taken by an earlier request. Nothing was read past that,
 * nothing was handed on, and nothing was run. */
export const NO_NEW_ANSWER_ERROR = "approval_already_answered";

/** The error a request is answered with when it answers a card, took no
 * answer, and at least one of its answers was given no take for want of
 * room. Nothing was handed on and nothing was run. The answers are as they
 * were, so the route would take them from a request that carried them again.
 * The page sends none: its card is answered, so it tells the person to ask
 * for the action again in a new message. */
export const APPROVAL_ROOM_FULL_ERROR = "approval_room_full";

/** The error a request is refused with when it answers a card while
 * carrying more approval answers than one request may. It names only the
 * count, which the sender already knows, so the page can say what happened.
 * A refusal about whose approval it is stays worded as it always was. */
export const TOO_MANY_ANSWERS_ERROR = "too_many_approval_answers";

/** The error a request that answers a card is refused with when the user
 * already has as many answer requests in flight as one user may. Nothing of
 * it was taken and nothing was run, so the route would take the same answer
 * from a later request. The page shows this refusal and the one for want of
 * room with one sentence of their own, not the request limiter's. */
export const TOO_MANY_ANSWER_REQUESTS_ERROR = "too_many_answer_requests";
