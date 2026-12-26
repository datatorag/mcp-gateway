import { randomInt } from "node:crypto";
import { ORGANIZATION_SLUG_ALPHABET, ORGANIZATION_SLUG_LENGTH } from "@datatorag-mcp/db";

/**
 * The code in an organization's address: generated, never chosen, and never
 * changed. It is an address and not a credential, so its length only has to
 * make a code unguessable.
 *
 * The alphabet is the lowercase consonants without `l` and `y`, and the
 * digits 2, 5, 6, 7, 8, and 9. It holds no vowel and no digit that reads as
 * one, so no code spells a word, and no symbol that is mistaken for another
 * (0 and o, 1 and l, either case of a letter), so a code read aloud or
 * retyped has one spelling.
 *
 * The alphabet and the length are the database's own, the ones the check on
 * the stored column is built from.
 */
export const ORGANIZATION_CODE_ALPHABET = ORGANIZATION_SLUG_ALPHABET;

export const ORGANIZATION_CODE_LENGTH = ORGANIZATION_SLUG_LENGTH;

/**
 * The one test of whether a string is shaped like a code. Everything that
 * asks uses this pattern, never one of its own.
 *
 * It carries no flag. Without `m`, `$` is the end of the input, so a code
 * followed by a newline is refused; without `g` or `y`, `test` keeps no
 * position between calls.
 */
export const ORGANIZATION_CODE_PATTERN = new RegExp(`^[${ORGANIZATION_CODE_ALPHABET}]{${ORGANIZATION_CODE_LENGTH}}$`);

/**
 * A new code. Each symbol is its own `crypto.randomInt` draw bounded by the
 * alphabet's length, which is uniform: no draw from a wider range is reduced
 * by a remainder, so no symbol is more likely than another.
 */
export function generateOrganizationCode(): string {
  let code = "";
  for (let i = 0; i < ORGANIZATION_CODE_LENGTH; i++) {
    code += ORGANIZATION_CODE_ALPHABET[randomInt(ORGANIZATION_CODE_ALPHABET.length)];
  }
  return code;
}
