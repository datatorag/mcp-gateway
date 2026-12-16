/**
 * The link to a draft in Gmail's web app.
 *
 * With the account's address, the link names it with `authuser`, Google's
 * account selector, so it opens that mailbox whichever account the browser
 * signed in to first (and asks the person to sign in to it when it is not
 * signed in). Without one it is the `/u/0/` link the draft tools always
 * answered: the browser's first signed-in account, kept for a call path where
 * the gateway names no account, so that path gets nothing worse.
 */
export function draftLink(messageId: string, account?: string): string {
  return account
    ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#drafts?compose=${messageId}`
    : `https://mail.google.com/mail/u/0/#drafts?compose=${messageId}`;
}
