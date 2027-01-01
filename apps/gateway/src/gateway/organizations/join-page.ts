/** The pages an invitation link shows. Words in `copy.ts`, shell shared with
 * the connect link's pages. */
import { escapeHtml } from "../../lib/escape-html";
import { standalonePage } from "../standalone-page";
import { JOIN_COPY } from "./copy";
import type { InviteView } from "./invites";

const p = (text: string) => `<p>${escapeHtml(text)}</p>`;
const post = (action: string, label: string) =>
  `<form method="post" action="${escapeHtml(action)}"><button type="submit">${escapeHtml(label)}</button></form>`;

export function renderJoin(invite: InviteView, opts: { action: string; signedIn: boolean }): string {
  return standalonePage(
    JOIN_COPY.title(invite.teamName),
    [
      p(JOIN_COPY.invited(invite.invitedBy, invite.address, invite.role)),
      ...(invite.seat === null
        ? [p(JOIN_COPY.keeps)]
        : [p(JOIN_COPY.keepsWithSeats), p(invite.seat ? JOIN_COPY.seatFree : JOIN_COPY.noSeatFree)]),
      p(JOIN_COPY.seen),
      p(invite.role === "owner" ? JOIN_COPY.ownerStays : JOIN_COPY.leave),
      post(opts.action, opts.signedIn ? JOIN_COPY.join(invite.teamName) : JOIN_COPY.signIn),
    ].join("\n    ")
  );
}

export function renderJoinOtherAccount(invite: InviteView, opts: { action: string; current: string }): string {
  return standalonePage(
    JOIN_COPY.otherTitle,
    `${p(JOIN_COPY.other(invite.address, opts.current, invite.invitedBy))}
    ${post(opts.action, JOIN_COPY.otherCta)}`
  );
}

/** The way on. `noreferrer`: the dashboard reports its referrer, and this page's address
 * holds the token. */
const onward = (href: string) =>
  `<a class="button" rel="noreferrer" href="${escapeHtml(href)}">${escapeHtml(JOIN_COPY.joinedCta)}</a>`;

export function renderJoined(teamName: string, href: string): string {
  return standalonePage(
    JOIN_COPY.joinedTitle(teamName),
    `${p(JOIN_COPY.joined)}
    ${onward(href)}`
  );
}

/** Unknown, expired, cancelled, or used: not told apart. So the line for
 * somebody who used it, and is signed out now, is there for everybody. */
export function renderJoinGone(href: string): string {
  return standalonePage(
    JOIN_COPY.goneTitle,
    `${p(JOIN_COPY.gone)}
    ${p(JOIN_COPY.goneJoined)}
    ${onward(href)}`
  );
}

export function renderJoinFailed(): string {
  return standalonePage(JOIN_COPY.failedTitle, p(JOIN_COPY.failed));
}
