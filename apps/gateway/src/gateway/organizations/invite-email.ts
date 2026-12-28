import { getEnv } from "@datatorag-mcp/config";
import type { OrganizationRole } from "@datatorag-mcp/db";
import { sendBrevoEmail } from "../../lib/brevo";
import { escapeHtml } from "../../lib/escape-html";

/**
 * The invitation to a team. Outbound copy: casual structure, standard
 * capitalization, the subject's included, one thing to do.
 *
 * It goes to somebody who may never have heard of us, and says two things a
 * person must know before joining: they keep their own login and accounts,
 * and what the people who run the team can see of their use.
 *
 * The sender is named by the address they sign in with, which their provider
 * verified, never by their profile name, which they can set to anything.
 */
export type InviteEmailInput = {
  teamName: string;
  role: OrganizationRole;
  /** The sender's sign-in address. */
  invitedBy: string;
  address: string;
  url: string;
  expiresAt: Date;
};

export const INVITE_EMAIL_SENDER_NAME = "DataToRAG";

export function inviteEmail(input: InviteEmailInput): { subject: string; text: string; html: string } {
  const expires = input.expiresAt.toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  const what = "DataToRAG connects the AI agent you already use to your work apps, like Gmail, Jira, and Notion.";
  const [ask, privacy] =
    input.role === "owner"
      ? [
          `${input.invitedBy} invited you to be the owner of the team ${input.teamName} on DataToRAG. ${what}`,
          "As the owner you can invite people and see how many tool calls and agent runs each person makes, not what's in them. Everyone keeps their own login and their own connected accounts.",
        ]
      : [
          `${input.invitedBy} invited you to join ${input.teamName} on DataToRAG. ${what}`,
          "You keep your own login and your own connected accounts. The team's owner and admins can see how many tool calls and agent runs you make, not what's in them.",
        ];
  const signIn = `You'll need a Google account: sign in with Google as ${input.address}, that's the address this invite is for. The link expires on ${expires}.`;
  const ignore = "If you weren't expecting this, you can ignore it.";

  const p = (inner: string) => `<p style="margin:0 0 16px">${inner}</p>`;
  const url = escapeHtml(input.url);
  return {
    subject: `Join ${input.teamName} on DataToRAG`,
    text: ["Hey,", ask, `Join the team: ${input.url}`, signIn, privacy, ignore].join("\n\n"),
    html: [
      `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#1C1917">`,
      p("Hey,"),
      p(escapeHtml(ask)),
      p(`Join the team: <a href="${url}">${url}</a>`),
      p(escapeHtml(signIn)),
      p(escapeHtml(privacy)),
      p(escapeHtml(ignore)),
      "</div>",
    ].join(""),
  };
}

/** Sends it. Never throws; false when it did not go out, and the caller then
 * says so and offers the link to send by hand. Replies go to the sender. */
export async function sendInviteEmail(input: InviteEmailInput): Promise<boolean> {
  const { subject, text, html } = inviteEmail(input);
  return sendBrevoEmail({
    to: input.address,
    subject,
    textContent: text,
    htmlContent: html,
    senderEmail: getEnv().LEADS_CONFIRMATION_FROM,
    senderName: INVITE_EMAIL_SENDER_NAME,
    replyTo: input.invitedBy,
  });
}
