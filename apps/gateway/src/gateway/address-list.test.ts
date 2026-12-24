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
