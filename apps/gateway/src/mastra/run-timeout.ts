/**
 * How long one run may take, from its start to its last step.
 *
 * The step and token ceilings act between model calls, so neither can end a
 * call that never answers. This can: the runtime aborts the call in flight
 * and starts no other. A tool call already under way finishes first, so a
 * write is not cut off. It is a limit against a stalled provider, not a
 * target, so both are well past what a run needs: about a minute a step at
 * the caps in `run-steps.ts`, and no less than twenty minutes.
 */
export const CHAT_RUN_TIMEOUT_MS = 20 * 60_000;
export const SKILL_RUN_TIMEOUT_MS = 60 * 60_000;
