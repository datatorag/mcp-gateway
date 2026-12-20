import { GwsApiError } from "../google-api/errors.js";
import type { CallContext } from "../call-context.js";
import { googleTail } from "./google-tail.js";

/**
 * SCRUM-536. A Google account with no Gmail (a Workspace account whose admin
 * switched Gmail off, or a Google account made without it) is refused by
 * Gmail on every request with a 400, reason failedPrecondition, message
 * "Mail service not enabled". The answer says so in words, names the account
 * the call ran as, and names the account argument and list_connected_accounts;
 * Google's code, reason, and message follow.
 *
 * Keyed on the failed request's service, so every Gmail tool and gws_run on
 * Gmail get the same answer, and on Google's reason. The message decides
 * between failedPrecondition refusals, because Gmail uses that reason for
 * other refusals too ("Precondition check failed."). No call is made: the
 * account is the one the gateway named for this session, and a Gmail lookup
 * of it would be refused the same way.
 *
 * The same test decides the `fault` `error-meta.ts` writes (`no_mailbox`):
 * the gateway does not meter it, because the call can never succeed on that
 * account (ruled by HQ, the class of not-connected).
 */

const NO_MAILBOX_REASON = "failedPrecondition";
const NO_MAILBOX_MESSAGE = '"Mail service not enabled"';

/** Gmail's refusal for a Google account with no Gmail. */
export function isNoMailbox(err: unknown): err is GwsApiError {
  return (
    err instanceof GwsApiError &&
    err.status === 400 &&
    err.request?.service === "gmail" &&
    err.reason === NO_MAILBOX_REASON &&
    err.message.includes(NO_MAILBOX_MESSAGE)
  );
}

export function noMailboxAnswer(err: unknown, context: CallContext): string | null {
  if (!isNoMailbox(err)) return null;
  const who = context.account ?? "This Google account";
  return (
    `${who} has no Gmail: Google answered that the mail service is not enabled for this account. ` +
    "That is a Google Workspace account whose admin has switched Gmail off, or a Google account made without Gmail. " +
    "The account argument runs the call as another connected Google account, and list_connected_accounts names the connected accounts. " +
    googleTail(err)
  );
}
