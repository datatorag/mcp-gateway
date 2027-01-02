/**
 * Every sentence the team routes and the invitation page say, in one place
 * for review. None of it names a team or an address the reader does not
 * already know of.
 */
import type { OrganizationRole } from "@datatorag-mcp/db";
import type { SeatRefusal } from "../billing/seat-purchase";
import type { CreateTeamResult, InviteRefusal, reinviteOwner } from "./invites";
import type { RemoveMemberResult } from "./store";
import { MAX_INVITES_PER_ADDRESS_PER_DAY, MAX_INVITES_PER_DAY, MAX_TEAM_SIZE, MAX_TEAMS_OWNED } from "./limits";

type RefusalOf<T> = Extract<T, { refused: unknown }> extends { refused: infer R } ? R : never;
export type TeamRefusal =
  | RefusalOf<CreateTeamResult>
  | RefusalOf<Awaited<ReturnType<typeof reinviteOwner>>>
  | InviteRefusal
  | Exclude<RemoveMemberResult, "removed">
  | SeatRefusal;

/** What each refusal answers: the status, and the words. `address` is the one
 * the person typed. */
export const TEAM_REFUSALS: Record<TeamRefusal, { status: number; say: (address: string) => string }> = {
  bad_name: {
    status: 400,
    say: () => "Use 1 to 60 characters: letters, numbers, spaces, and simple punctuation. Web addresses aren't allowed.",
  },
  bad_address: { status: 400, say: () => "Enter a full email address, like name@company.com." },
  not_found: { status: 404, say: () => "Not found" },
  not_allowed: { status: 403, say: () => "Only the team's owner and admins can do that." },
  // Also what an admin gets for the owner's invitation, when there is no owner.
  owner_only: { status: 403, say: () => "Your role in this team doesn't allow that." },
  owner_stays: { status: 409, say: () => "The owner can't leave the team or be removed from it." },
  already_member: { status: 409, say: (address) => `${address} is already in this team.` },
  has_owner: { status: 409, say: () => "This team already has an owner." },
  team_full: {
    status: 409,
    say: () => `A team can have ${MAX_TEAM_SIZE} people, counting pending invites. Remove someone or cancel an invite first.`,
  },
  too_many_invites: {
    status: 429,
    say: () => `This team has sent ${MAX_INVITES_PER_DAY} invites in the last 24 hours. Try again tomorrow.`,
  },
  address_limit: {
    status: 429,
    // No address: the limit counts a mailbox, which may not be spelled as typed.
    say: () => `This person has had ${MAX_INVITES_PER_ADDRESS_PER_DAY} invites in the last 24 hours. Try again tomorrow.`,
  },
  too_many_teams: {
    status: 409,
    say: (address) => `${address} already owns ${MAX_TEAMS_OWNED} teams, counting invites.`,
  },
  seats_off: { status: 404, say: () => "Not found" },
  bad_seats: {
    status: 400,
    say: () => `Pick at least one seat for each person on the team, and ${MAX_TEAM_SIZE} at most.`,
  },
  has_seats: { status: 409, say: () => "This team already has seats." },
  no_seats: { status: 409, say: () => "This team has no seats." },
  seats_changed: { status: 409, say: () => "The number of seats or the amount has changed. Check it and try again." },
  payment_due: { status: 409, say: () => "We couldn't charge your card for this team. Update your card first, then add seats." },
  payment_pending: {
    status: 409,
    say: () => "A payment for this team may still be going through. Wait a minute, then reload this page.",
  },
  declined: { status: 402, say: () => "The payment didn't go through, so nothing changed. Update your card and try again." },
};

const AS_ROLE: Record<OrganizationRole, string> = { owner: "its owner", admin: "an admin", member: "a member" };

/** The sender, or a stand-in once their account is gone. */
const sender = (invitedBy: string | null) => invitedBy ?? "Someone on the team";

export const JOIN_COPY = {
  title: (team: string) => `Join ${team} on DataToRAG`,
  invited: (invitedBy: string | null, address: string, role: OrganizationRole) =>
    `${sender(invitedBy)} invited ${address} to this team as ${AS_ROLE[role]}.`,
  keeps:
    "You keep your own login, your own connected accounts, and your own plan. Nobody on the team can use your accounts.",
  keepsWithSeats:
    "You keep your own login and your own connected accounts. Nobody on the team can use your accounts.",
  seatOpen:
    "The team has an open Pro seat right now, so you'd join on Pro. If you already pay for Pro, that keeps renewing until you cancel it on your Billing page.",
  noSeatOpen: "The team has no open Pro seat right now, so you'd join on your own plan.",
  seen: "Everyone on the team can see your name, your sign-in address, your role, and the day you joined. The owner and admins can also see how many tool calls and agent runs you make from the day you join. They can't see what's in them.",
  leave: "You can leave at any time from the Team page.",
  ownerStays: "As the owner you can't leave the team yourself.",
  signIn: "Sign in with Google to join",
  join: (team: string) => `Join ${team}`,
  otherTitle: "This invite is for a different account",
  other: (address: string, current: string, invitedBy: string | null) =>
    `This invite is for ${address}. You're signed in as ${current}. Sign in as ${address} to accept, or ask ${invitedBy ?? "the person who invited you"} to invite ${current}.`,
  otherCta: "Sign in with another account",
  goneTitle: "This invite link doesn't work anymore",
  gone: "It may have expired, been canceled, or already been used. Ask the person who invited you for a new one.",
  failedTitle: "Something went wrong",
  failed: "Try opening the link again.",
  goneJoined: "Already joined? Go to your dashboard.",
  joinedTitle: (team: string) => `You're in ${team}`,
  joined: "Nothing changes for your agent or your connected accounts.",
  joinedCta: "Go to your dashboard",
} as const;
