/** The invitation email: what it must say, and what it must never carry. */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InviteEmailInput } from "./invite-email";

const send = vi.hoisted(() => vi.fn());
vi.mock("../../lib/brevo", () => ({ sendBrevoEmail: send }));
vi.mock("@datatorag-mcp/config", () => ({ getEnv: () => ({ LEADS_CONFIRMATION_FROM: "sender@example.test" }) }));

const { inviteEmail, sendInviteEmail } = await import("./invite-email");

const input: InviteEmailInput = {
  teamName: "Smith & Co.",
  role: "member",
  invitedBy: "ana@example.test",
  address: "tom@example.test",
  url: "https://example.test/join/abc",
  expiresAt: new Date("2027-01-01T23:30:00Z"),
};

beforeEach(() => {
  send.mockReset().mockResolvedValue(true);
});

describe.each(["member", "admin", "owner"] as const)("the email to a new %s", (role) => {
  const email = inviteEmail({ ...input, role });

  it("names the sender, the team, the address, the link, and the day it expires", () => {
    for (const said of ["ana@example.test", "Smith & Co.", "tom@example.test", input.url, "January 1, 2027"]) {
      expect(email.text).toContain(said);
    }
  });

  it("says what the people who run the team can see, and that accounts stay the person's own", () => {
    expect(email.text).toMatch(/how many tool calls and agent runs .+, not what's in them/);
    expect(email.text).toMatch(/own login and (your|their) own connected accounts/);
  });

  it("says that it takes a Google account", () => {
    expect(email.text).toContain("You'll need a Google account: sign in with Google as tom@example.test, that's the address this invite is for.");
  });

  it("has a capitalized subject and no long dash", () => {
    expect(email.subject).toBe("Join Smith & Co. on DataToRAG");
    expect(email.text).not.toMatch(/[\u2013\u2014]/);
  });
});

it("tells only the owner that they run the team", () => {
  expect(inviteEmail({ ...input, role: "owner" }).text).toContain("to be the owner of the team");
  for (const role of ["admin", "member"] as const) {
    expect(inviteEmail({ ...input, role }).text).not.toContain("to be the owner");
  }
});

describe("sendInviteEmail", () => {
  it("sends to the invited address, with replies to the person who invited them", async () => {
    expect(await sendInviteEmail(input)).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        to: "tom@example.test",
        replyTo: "ana@example.test",
        senderEmail: "sender@example.test",
        senderName: "DataToRAG",
      })
    );
  });

  it("sends no HTML part, whose link the email provider would route through its click tracking", async () => {
    await sendInviteEmail(input);
    const [sent] = send.mock.calls[0];
    expect(sent).not.toHaveProperty("htmlContent");
    expect(sent.textContent).toContain(`Join the team: ${input.url}\n`);
  });

  it("says when it did not go out", async () => {
    send.mockResolvedValue(false);
    expect(await sendInviteEmail(input)).toBe(false);
  });
});
