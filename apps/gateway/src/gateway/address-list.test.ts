/**
 * The strict address-list parser. The addresses here are invented.
 */

import { describe, expect, it } from "vitest";
import { parseAddressList, AddressParseError } from "./address-list";

const READER = "reader@example.test";
const STRANGER = "someone.else@example.test";

describe("the address parser on its own", () => {
  it("keeps a comma inside a quoted display name", () => {
    const parsed = parseAddressList(`"Reader, Smoke" <${READER}>`);
    expect(parsed.map((p) => p.address)).toEqual([READER]);
  });

  it("reads several addresses", () => {
    expect(parseAddressList(`${READER}, Smoke <${STRANGER}>`).map((p) => p.address)).toEqual([READER, STRANGER]);
  });

  it("treats an absent header as no addresses, not as an error", () => {
    expect(parseAddressList(undefined)).toEqual([]);
    expect(parseAddressList("")).toEqual([]);
  });

  it.each([
    ["an unterminated quote", `"Reader <${READER}>`],
    ["a group syntax with no address", "undisclosed-recipients:;"],
    ["a bare word", "nobody"],
    ["two @ signs", "a@b@example.test"],
    ["a domain with no dot", "reader@localhost"],
    ["trailing text after the angle brackets", `<${READER}> and friends`],
    ["an empty entry between commas", `${READER}, , ${READER}`],
  ])("refuses %s", (_label, input) => {
    expect(() => parseAddressList(input)).toThrow(AddressParseError);
  });
});

/* What a caller that decides from this parser is relying on. The last group
 * is what the parser reads past or folds: a caller for whom that matters has
 * to look at the string itself, as `outward-targets.ts` does. */
describe("what the address parser accepts and refuses", () => {
  const addresses = (input: unknown) => parseAddressList(input).map((p) => p.address);

  it.each([
    ["a bare address", READER, [READER]],
    ["an address in capitals, lowercased", "Reader@Example.TEST", [READER]],
    ["a quoted display name", `"Smoke" <${READER}>`, [READER]],
    ["an unquoted display name", `Smoke Reader <${READER}>`, [READER]],
    ["angle brackets alone", `<${READER}>`, [READER]],
    ["spaces inside the angle brackets", `< ${READER} >`, [READER]],
    ["spaces around the entries", `  ${READER} ,  ${STRANGER}  `, [READER, STRANGER]],
    ["a plus address, kept as written", "reader+tag@example.test", ["reader+tag@example.test"]],
  ])("accepts %s", (_label, input, expected) => {
    expect(addresses(input)).toEqual(expected);
  });

  it.each([
    ["an empty string", ""],
    ["a string of spaces", "   "],
    ["undefined", undefined],
    ["null", null],
  ])("reads %s as no addresses", (_label, input) => {
    expect(addresses(input)).toEqual([]);
  });

  it.each([
    ["a list where a string belongs", [READER]],
    ["a number", 5],
    ["a trailing comma", `${READER},`],
    ["a leading comma", `,${READER}`],
    ["a group with members", `Team: ${READER}, ${STRANGER};`],
    ["a group with one member", `Team: ${READER};`],
    ["addresses separated by a semicolon", `${READER}; ${STRANGER}`],
    ["a quoted local part", `"reader"@example.test`],
    ["a quoted name that holds an angle address", `"x <${STRANGER}>" <${READER}>`],
    ["two angle addresses in one entry", `<${READER}> <${STRANGER}>`],
    ["nested angle brackets", `<<${READER}>>`],
    ["an unterminated comment", `${READER} (oops`],
    ["a second header line", `${READER}\r\nBcc: ${STRANGER}`],
    ["an escaped comma", `${READER}\\, ${STRANGER}`],
    ["a trailing backslash", `${READER}\\`],
  ])("refuses %s", (_label, input) => {
    expect(() => parseAddressList(input)).toThrow(AddressParseError);
  });

  it.each([
    ["a comment, which it skips", `${READER} (work)`, [READER]],
    ["a comment holding a comma and another address", `${READER} (, ${STRANGER})`, [READER]],
    ["an address standing where a display name goes", `${STRANGER} <${READER}>`, [READER]],
    ["a group name before an angle address", `${STRANGER}: <${READER}>`, [READER]],
    ["a group name joined to an address, as one address", `Team:${READER}`, [`team:${READER}`]],
    // U+212A, the Kelvin sign, lowercases to an ASCII k.
    ["a letter from outside ASCII, folded by lowercasing", "smo\u212Ae@example.test", ["smoke@example.test"]],
  ])("reads past %s", (_label, input, expected) => {
    expect(addresses(input)).toEqual(expected);
  });
});
