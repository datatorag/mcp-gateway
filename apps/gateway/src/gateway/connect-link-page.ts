/**
 * The pages a connect link shows (SCRUM-466). Self-contained like the
 * duplicate page: plain HTML from Express, light and dark, no script, no
 * Next bundle. Google's link page is the consent interstitial itself, with
 * its button posting to the link (see `renderConnectInterstitial`).
 *
 * Nothing here names a DataToRAG account beyond the masked sign-in email of
 * the account a link was made for.
 */
import type { DuplicateProvider } from "./connect-duplicate";
import { byConnector } from "./connectors/registry";
import { escapeHtml } from "../lib/escape-html";
import { standalonePage as page } from "./standalone-page";

/** What the account is called on these pages, per provider. */
const ACCOUNT_NOUN: Record<DuplicateProvider, string> = byConnector("accountNoun");

/** The pages' words, in one place for review. */
export const CONNECT_LINK_COPY = {
  title: (service: string) => `Connect ${service} to DataToRAG`,
  lead: (masked: string) => `It will be added to the DataToRAG account signed in as ${masked}.`,
  cta: (provider: string) => `Continue to ${provider}`,
  expiredTitle: "This link has expired",
  expiredBody: "Ask your agent to connect again.",
  otherAccountTitle: "This link was made for a different DataToRAG account",
  otherAccountBody: "It is not the one signed in here. Sign out, then open the link again.",
  signOut: "Sign out",
  confirmTitle: (noun: string) => `Your ${noun} was not connected yet`,
  confirmBody:
    "DataToRAG needs to confirm it is you. Sign in, and the connect picks up where it left off.",
  confirmCta: "Sign in to continue",
  doneTitle: (service: string) => `${service} is connected`,
  doneBody: "Go back to your agent, it can use it now.",
  partialTitle: (service: string) => `${service} is connected, with some access missing`,
  partialBody: (missing: string) =>
    `Not allowed on the consent screen: ${missing}. Ask your agent to connect again and tick every box.`,
  failedTitle: "That did not connect",
  failedBody: "Ask your agent to connect again.",
} as const;

/** The provider's own name on the button. */
const PROVIDER_NAME: Record<DuplicateProvider, string> = byConnector("providerName");

/** Atlassian's and Notion's link page: who it is for, and one button that
 * posts to the link. Google's is the consent interstitial. */
export function renderConnectLinkPage(opts: {
  provider: DuplicateProvider;
  service: string;
  maskedSignIn: string;
  action: string;
}): string {
  return page(
    CONNECT_LINK_COPY.title(opts.service),
    `<p>${escapeHtml(CONNECT_LINK_COPY.lead(opts.maskedSignIn))}</p>
    <form method="post" action="${escapeHtml(opts.action)}">
      <button type="submit">${escapeHtml(CONNECT_LINK_COPY.cta(PROVIDER_NAME[opts.provider]))}</button>
    </form>`
  );
}

/** An expired, spent or unknown link: the three are not told apart. */
export function renderConnectLinkExpired(): string {
  return page(CONNECT_LINK_COPY.expiredTitle, `<p>${escapeHtml(CONNECT_LINK_COPY.expiredBody)}</p>`);
}

/** The browser is signed in as a different DataToRAG user. */
export function renderConnectLinkOtherAccount(): string {
  return page(
    CONNECT_LINK_COPY.otherAccountTitle,
    `<p>${escapeHtml(CONNECT_LINK_COPY.otherAccountBody)}</p>
    <form method="post" action="/auth/logout">
      <button type="submit">${escapeHtml(CONNECT_LINK_COPY.signOut)}</button>
    </form>`
  );
}

/** A connect from a browser with no session whose provider account is not
 * the link user's sign-in email: nothing was stored, sign in first. */
export function renderConnectLinkConfirm(opts: { provider: DuplicateProvider; signInHref: string }): string {
  return page(
    CONNECT_LINK_COPY.confirmTitle(ACCOUNT_NOUN[opts.provider]),
    `<p>${escapeHtml(CONNECT_LINK_COPY.confirmBody)}</p>
    <a class="button" href="${escapeHtml(opts.signInHref)}">${escapeHtml(CONNECT_LINK_COPY.confirmCta)}</a>`
  );
}

/** Where a link-started connect ends: back to the conversation. `missing`
 * names what a partial Google grant left out. */
export function renderConnectDone(service: string | null, missing: string[] = []): string {
  if (service === null) {
    return page(CONNECT_LINK_COPY.failedTitle, `<p>${escapeHtml(CONNECT_LINK_COPY.failedBody)}</p>`);
  }
  if (missing.length > 0) {
    return page(
      CONNECT_LINK_COPY.partialTitle(service),
      `<p>${escapeHtml(CONNECT_LINK_COPY.partialBody(missing.join(", ")))}</p>`
    );
  }
  return page(CONNECT_LINK_COPY.doneTitle(service), `<p>${escapeHtml(CONNECT_LINK_COPY.doneBody)}</p>`);
}
