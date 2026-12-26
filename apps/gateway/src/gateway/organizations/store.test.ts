/** The team store's two rules that need no database: names and rank. */

import { describe, expect, it } from "vitest";
import { ORGANIZATION_ROLES, ORGANIZATION_SLUG_ALPHABET, ORGANIZATION_SLUG_LENGTH } from "@datatorag-mcp/db";
import { ORGANIZATION_CODE_ALPHABET, ORGANIZATION_CODE_LENGTH } from "../access/organization-code";
import { mayManage, teamName, TEAM_NAME_MAX } from "./store";

describe("teamName", () => {
  it.each([
    ["Acme", "Acme"],
    ["  Acme   Labs ", "Acme Labs"],
    ["Acme Inc.", "Acme Inc."],
    ["Smith, Jones & Co. (West)", "Smith, Jones & Co. (West)"],
    ["Ana's team", "Ana's team"],
    ["Équipe 7", "Équipe 7"],
    ["開発チーム", "開発チーム"],
    ["टीम", "टीम"],
    ["a".repeat(TEAM_NAME_MAX), "a".repeat(TEAM_NAME_MAX)],
  ])("keeps %j", (raw, kept) => {
    expect(teamName(raw)).toBe(kept);
  });

  it.each([
    ["nothing", ""],
    ["only spaces", "   "],
    ["only punctuation", "&-."],
    ["one character too many", "a".repeat(TEAM_NAME_MAX + 1)],
    ["a web address", "https://example.test"],
    ["a bare domain", "example.com"],
    ["a domain in a sentence", "Visit example.com now"],
    ["an email address", "someone@example"],
    ["a line break", "Acme\nJoin now"],
    ["a tab", "Acme\tLabs"],
    ["markup", "<b>Acme</b>"],
    ["a right-to-left override", "Acme\u202eLabs"],
    ["a zero-width space", "Acme\u200bLabs"],
    ["a letter that shows as nothing", "\u3164"],
    ["a domain split by an invisible mark", "example.\u034fcom"],
    ["a domain split by a variation selector", "example.\ufe0fcom"],
    ["a domain with a visible mark after the dot", "example.\u0301com"],
    ["a number", 7],
    ["nothing at all", undefined],
  ])("refuses %s", (_what, raw) => {
    expect(teamName(raw)).toBeNull();
  });
});

describe("mayManage", () => {
  it("nobody manages a role equal to or above their own", () => {
    const allowed = ORGANIZATION_ROLES.flatMap((actor) =>
      ORGANIZATION_ROLES.filter((target) => mayManage(actor, target)).map((target) => `${actor} > ${target}`)
    );
    expect(allowed).toEqual(["owner > admin", "owner > member", "admin > member"]);
  });
});

it("the code generator draws the shape the table's check holds", () => {
  expect(ORGANIZATION_CODE_ALPHABET).toBe(ORGANIZATION_SLUG_ALPHABET);
  expect(ORGANIZATION_CODE_LENGTH).toBe(ORGANIZATION_SLUG_LENGTH);
});
