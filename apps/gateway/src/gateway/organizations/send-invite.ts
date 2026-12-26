import { getEnv } from "@datatorag-mcp/config";
import { users, type Database, type OrganizationRole } from "@datatorag-mcp/db";
import { eq } from "drizzle-orm";
import { sendInviteEmail } from "./invite-email";
import type { NewInvite } from "./invites";

export function inviteUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/$/, "")}/join/${token}`;
}

/** Emails an invitation that was just written. The link is answered too, once
 * and only to the person who sent it: a first email to a stranger can land in
 * spam, and the link works for nobody but the address it was made for. */
export async function deliverInvite(
  db: Database,
  input: { senderId: string; teamName: string; role: OrganizationRole; address: string; invite: NewInvite }
): Promise<{ inviteId: string; address: string; url: string; emailed: boolean }> {
  const { senderId, teamName, role, address, invite } = input;
  const url = inviteUrl(getEnv().GATEWAY_BASE_URL, invite.token);
  const [sender] = await db.select({ email: users.email }).from(users).where(eq(users.id, senderId)).limit(1);
  // Their account went away since: the invitation stands, with nobody to name.
  if (!sender) return { inviteId: invite.id, address, url, emailed: false };
  const emailed = await sendInviteEmail({
    teamName,
    role,
    invitedBy: sender.email,
    address,
    url,
    expiresAt: invite.expiresAt,
  });
  return { inviteId: invite.id, address, url, emailed };
}
