/** The Team page's words, in one place for review. What a refusal says comes
 * from the server (`gateway/organizations/copy.ts`). */
import type { OrganizationRole } from "@datatorag-mcp/db";

export const ROLE_LABEL: Record<OrganizationRole, string> = { owner: "Owner", admin: "Admin", member: "Member" };

export const TEAM_COPY = {
  title: "Team",
  intro:
    "Create a team to see everyone who uses DataToRAG with you in one place. Each person keeps their own login, connected accounts, and plan.",
  create: "Create team",
  teamName: "Team name",
  ownerEmail: "Owner's email address",
  waitingTitle: "Waiting for an owner",
  waiting: (address: string) => `Waiting for ${address} to accept`,
  noOwner: "No open invite for an owner",
  otherOwner: "Invite a different owner",
  email: "Email address",
  role: "Role",
  invite: "Send invite",
  sent: (address: string) =>
    `Invite sent to ${address}. If it doesn't arrive, send them this link yourself. It only works for that address.`,
  notSent: (address: string) =>
    `We couldn't send the email to ${address}. Send them this link yourself. It only works for that address.`,
  copy: "Copy link",
  copied: "Copied",
  pending: "Pending invites",
  invitedBy: (address: string) => `Invited by ${address}`,
  expires: (date: string) => `Expires ${date}`,
  expired: "Expired",
  cancelInvite: "Cancel invite",
  members: "Members",
  columns: { name: "Name", role: "Role", joined: "Joined", seat: "Seat", toolCalls: "Tool calls", agentRuns: "Agent runs" },
  totals:
    "This month (UTC), counted from the day each person joined. You see totals only, never what a call or a run contained.",
  memberNote: "The owner and admins can see how many tool calls and agent runs you make, not what's in them.",
  hasSeat: "Pro",
  noSeat: "No seat",
  memberSeat: "Your Pro plan comes from your seat on this team.",
  remove: "Remove",
  removeAsk: (address: string, team: string) =>
    `Remove ${address} from ${team}? They keep their login, connected accounts, and plan. You'll stop seeing their totals, and any open invites they sent are canceled.`,
  removeAskSeat: (address: string, team: string) =>
    `Remove ${address} from ${team}? They keep their login and connected accounts, and lose their Pro seat. You'll stop seeing their totals, and any open invites they sent are canceled.`,
  keep: "Keep",
  leave: "Leave team",
  leaveAsk: (team: string) =>
    `Leave ${team}? You keep your login, connected accounts, and plan. To come back you'll need a new invite.`,
  leaveAskSeat: (team: string) =>
    `Leave ${team}? You keep your login and connected accounts, and lose the Pro seat the team gives you. To come back you'll need a new invite.`,
  stay: "Stay",
  seats: {
    title: "Seats",
    intro: "A seat gives one person on the team Pro, and you pay for it. Everyone keeps their own login, connected accounts, and allowance.",
    atLeast: (people: number) =>
      people === 1
        ? "You have 1 person on the team, so you need at least 1 seat."
        : `You have ${people} people on the team, so you need at least ${people} seats.`,
    number: "Seats",
    monthly: "Monthly",
    yearly: "Yearly",
    billed: "Billed",
    buy: "Buy seats",
    bought: "Your payment went through. Your seats will show up here in a moment.",
    summary: (paid: number, open: number) => `${paid} ${paid === 1 ? "seat" : "seats"}, ${open} open.`,
    renews: (date: string) => `Renews ${date}.`,
    ends: (date: string) => `Your seats end on ${date}. After that, nobody has Pro from this team.`,
    pastDue:
      "We couldn't charge your card for this team. Everyone with a seat keeps Pro while we try again. Update your card so they don't lose it.",
    without: (n: number) =>
      n === 1
        ? "1 person on the team doesn't have a seat, so they're on their own plan. Add a seat to give them Pro."
        : `${n} people on the team don't have a seat, so they're on their own plans. Add seats to give them Pro.`,
    add: "Add seats",
    remove: "Remove open seats",
    portal: "Payment and invoices",
    howMany: "How many",
    next: "Continue",
    addAsk: (n: number, now: string, total: number, each: string | null, interval: "monthly" | "yearly") =>
      `Add ${n} ${n === 1 ? "seat" : "seats"}? You'll be charged ${now} now for the rest of this period.` +
      (each ? ` After that, ${total} seats are ${each} a ${interval === "yearly" ? "year" : "month"}.` : ""),
    addYes: "Add and pay",
    removeAsk: (n: number) =>
      `Remove ${n} open ${n === 1 ? "seat" : "seats"}? The unused time comes off your next invoice. It isn't refunded to your card.`,
    removeYes: "Remove",
    no: "Not now",
  },
  wentWrong: "Something went wrong. Try again.",
  gone: "That's no longer there.",
  outOfDate: "We couldn't refresh this page. Reload it to see the latest.",
} as const;
