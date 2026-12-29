/** The team store's two rules that need no database: names and rank. */

import { describe, expect, it } from "vitest";
import { ORGANIZATION_ROLES } from "@datatorag-mcp/db";
import { mayManage } from "./rank";
import { teamName, TEAM_NAME_MAX } from "./store";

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
    // The look-alikes of a dot, as the letters and digits they are.
    ["فريق ٢٠٢٦", "فريق ٢٠٢٦"],
    ["Team ٢٠", "Team ٢٠"],
    ["تیم ۲۰۲۶", "تیم ۲۰۲۶"],
    ["ᓀᐦᐃᔭᐧ", "ᓀᐦᐃᔭᐧ"],
    // A dot or the word, with no web address behind it.
    ["Acme Inc. AI", "Acme Inc. AI"],
    ["St. Combe", "St. Combe"],
    ["Polka Dot Company", "Polka Dot Company"],
    ["Net and Com", "Net and Com"],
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
    ["a domain with a space after the dot", "acme. com"],
    ["a domain with spaces around the dot", "acme . COM"],
    ["a domain with the dot in brackets", "acme(.)com"],
    ["a domain with the dot spelled out", "acme dot com"],
    ["a domain with the dot spelled out in brackets", "acme (DOT) org"],
    ["a Lisu letter for the dot", "acme\ua4f8com"],
    ["a Canadian syllabic for the dot", "acme\u1427com"],
    ["a half length mark for the dot", "acme\u02d1com"],
    ["an Arabic zero for the dot", "acme\u0660com"],
    ["a Persian zero for the dot", "acme\u06f0com"],
    ["a Latin letter shaped like a dot", "acme\ua78fcom"],
    ["a look-alike dot with spaces", "acme \ua4f8 com"],
    ["a look-alike dot in a Cyrillic domain", "пример\u0660рф"],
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
