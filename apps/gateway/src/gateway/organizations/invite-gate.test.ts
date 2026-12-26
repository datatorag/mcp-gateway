/**
 * Who can be invited while teams are for internal and test addresses only.
 * The real gate, from what a caller sends to the answer: every other suite
 * replaces `isInternalEmail`, so none of them would see it let somebody in.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@datatorag-mcp/config", async (orig) => ({
  ...(await orig<typeof import("@datatorag-mcp/config")>()),
  getEnv: () => ({ INTERNAL_EXCLUDE_EMAILS: "tester@example.test, Second.Tester@Example.test,," }),
}));

const { canInviteAddress, inviteAddress } = await import("./invites");

/** Our own domain. The addresses below are made up from it, so that none is
 * written out here. */
const OURS = "datatorag.com";

/** As the routes ask it. */
function allowed(raw: unknown): boolean {
  const address = inviteAddress(raw);
  return address !== null && canInviteAddress(address);
}

describe("the internal-address gate", () => {
  it.each([
    `someone@${OURS}`,
    `Someone@${OURS.toUpperCase()}`,
    `  someone@${OURS} `,
    // Plus-addressing at our own domain is still our own mailbox.
    `someone+team@${OURS}`,
    "tester@example.test",
    "TESTER@EXAMPLE.TEST",
    "second.tester@example.test",
  ])("lets in %j", (raw) => {
    expect(allowed(raw)).toBe(true);
  });

  it.each([
    ["another domain", "someone@example.test"],
    ["a trailing dot", `someone@${OURS}.`],
    ["a subdomain", "someone@mail.datatorag.com"],
    ["our domain as the start of another", `someone@${OURS}.example.test`],
    ["our domain as the end of another", "someone@notdatatorag.com"],
    ["our domain in the local part", "datatorag.com@example.test"],
    ["our address in the local part", `someone@${OURS}@example.test`],
    ["a percent route", "someone%example.test@example.test"],
    ["a display name", `Someone <someone@${OURS}>`],
    ["our address as another's display name", `"someone@${OURS}" <evil@example.test>`],
    ["a quoted local part", `"evil@example.test"@${OURS}`],
    ["a Cyrillic look-alike", "someone@d\u0430tatorag.com"],
    ["a full-width look-alike", "someone@datatorag\uff0ecom"],
    ["a dotless i, which lowercases to itself", "tester@examp\u0131e.test"],
    ["an invisible character", "someone@data\u200btorag.com"],
    ["a second recipient", `evil@example.test,someone@${OURS}`],
    ["a line break", `evil@example.test\nsomeone@${OURS}`],
    ["a listed address with a plus", "tester+1@example.test"],
    ["a listed address as a prefix", "tester@example.test.example.test"],
    ["nothing, which the list's empty entries are too", ""],
    ["a list", [`someone@${OURS}`]],
    ["an object", { address: `someone@${OURS}` }],
  ])("keeps out %s", (_what, raw) => {
    expect(allowed(raw)).toBe(false);
  });
});
