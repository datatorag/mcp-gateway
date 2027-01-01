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
  columns: { name: "Name", role: "Role", joined: "Joined", toolCalls: "Tool calls", agentRuns: "Agent runs" },
  totals:
    "This month (UTC), counted from the day each person joined. You see totals only, never what a call or a run contained.",
  memberNote: "The owner and admins can see how many tool calls and agent runs you make, not what's in them.",
  remove: "Remove",
  removeAsk: (address: string, team: string) =>
    `Remove ${address} from ${team}? They keep their login, connected accounts, and plan. You'll stop seeing their totals, and any open invites they sent are canceled.`,
  removeAskSeat: (address: string, team: string, asking: OrganizationRole) =>
    `Remove ${address} from ${team}? They keep their login and connected accounts, and lose ${asking === "owner" ? "the Pro seat you pay for" : "their Pro seat"}. You'll stop seeing their totals, and any open invites they sent are canceled.`,
  keep: "Keep",
  leave: "Leave team",
  leaveAsk: (team: string) =>
    `Leave ${team}? You keep your login, connected accounts, and plan. To come back you'll need a new invite.`,
  leaveAskSeat: (team: string) =>
    `Leave ${team}? You keep your login and connected accounts, and lose the Pro seat the team gives you. To come back you'll need a new invite.`,
  stay: "Stay",
  wentWrong: "Something went wrong. Try again.",
  gone: "That's no longer there.",
  outOfDate: "We couldn't refresh this page. Reload it to see the latest.",
} as const;
