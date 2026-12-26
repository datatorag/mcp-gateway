/**
 * What a team may send an invitation to: one plain address, and nothing a mail
 * server could read as another one, as two, or as a header. Whose address it
 * is does not matter.
 */
import { describe, expect, it } from "vitest";
import { inviteAddress } from "./invites";

describe("an invited address", () => {
  it.each([
    ["someone@example.test", "someone@example.test"],
    ["  Someone@Example.Test ", "someone@example.test"],
    ["someone+team@mail.example.test", "someone+team@mail.example.test"],
    ["o'brien@example.test", "o'brien@example.test"],
  ])("takes %j", (raw, stored) => {
    expect(inviteAddress(raw)).toBe(stored);
  });

  it.each([
    ["no domain", "someone"],
    ["a trailing dot", "someone@example.test."],
    ["two at signs", "someone@example.test@example.test"],
    ["a display name", "Someone <someone@example.test>"],
    ["an address as the display name", `"boss@example.test" <evil@example.test>`],
    ["a quoted local part", `"evil@example.test"@example.test`],
    ["a Cyrillic look-alike", "someone@ex\u0430mple.test"],
    ["a full-width look-alike", "someone@example\uff0etest"],
    ["a dotless i, which lowercases to itself", "someone@examp\u0131e.test"],
    ["an invisible character", "someone@exa\u200bmple.test"],
    ["a second recipient", "one@example.test,two@example.test"],
    ["a line break", "one@example.test\ntwo@example.test"],
    ["a header", "one@example.test\r\nBcc: two@example.test"],
    ["more than an address can hold", `${"a".repeat(250)}@example.test`],
    ["nothing", ""],
    ["a list", ["someone@example.test"]],
    ["an object", { address: "someone@example.test" }],
  ])("refuses %s", (_what, raw) => {
    expect(inviteAddress(raw)).toBeNull();
  });
});
