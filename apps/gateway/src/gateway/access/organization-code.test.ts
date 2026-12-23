/**
 * The organization code: its alphabet, its shape, and how it is drawn.
 *
 * `node:crypto` is wrapped so one test can read the bound each draw was made
 * with and hand back chosen indexes. Every other test draws for real.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const draws = vi.hoisted(() => ({
  bounds: [] as number[],
  next: null as null | (() => number),
}));

vi.mock("node:crypto", async (orig) => {
  const actual = await orig<typeof import("node:crypto")>();
  return {
    ...actual,
    randomInt: (max: number) => {
      draws.bounds.push(max);
      return draws.next ? draws.next() : actual.randomInt(max);
    },
  };
});

const {
  ORGANIZATION_CODE_ALPHABET,
  ORGANIZATION_CODE_LENGTH,
  ORGANIZATION_CODE_PATTERN,
  generateOrganizationCode,
} = await import("./organization-code");

afterEach(() => {
  draws.bounds = [];
  draws.next = null;
});

/** A code that is well shaped, built from the alphabet by position. */
const WELL_SHAPED = ORGANIZATION_CODE_ALPHABET.slice(0, ORGANIZATION_CODE_LENGTH);

describe("the alphabet", () => {
  it("is 25 distinct symbols: the consonants without l and y, and the digits 2, 5, 6, 7, 8, 9", () => {
    const consonants = "bcdfghjkmnpqrstvwxz";
    const digits = "256789";
    expect(ORGANIZATION_CODE_ALPHABET).toHaveLength(25);
    expect(new Set(ORGANIZATION_CODE_ALPHABET).size).toBe(25);
    expect([...ORGANIZATION_CODE_ALPHABET].sort().join("")).toBe([...digits, ...consonants].sort().join(""));
  });

  it("has no vowel, no digit that reads as one, and nothing mistaken for another symbol", () => {
    for (const absent of "aeiouy" + "0134" + "l" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
      expect(ORGANIZATION_CODE_ALPHABET, absent).not.toContain(absent);
    }
  });
});

describe("the pattern", () => {
  it("is the alphabet and the length in the plain form a database check can carry", () => {
    expect(ORGANIZATION_CODE_PATTERN.source).toBe("^[256789bcdfghjkmnpqrstvwxz]{12}$");
    expect(ORGANIZATION_CODE_PATTERN.source).toBe(`^[${ORGANIZATION_CODE_ALPHABET}]{${ORGANIZATION_CODE_LENGTH}}$`);
    // The pattern is built from the alphabet and the length, so neither may
    // hold a character with a meaning of its own in a pattern.
    expect(ORGANIZATION_CODE_ALPHABET).toMatch(/^[a-z0-9]+$/);
    expect(Number.isInteger(ORGANIZATION_CODE_LENGTH) && ORGANIZATION_CODE_LENGTH > 0).toBe(true);
    // No flag: not `i` (one spelling), not `m` (`$` is the end of the input),
    // not `g` or `y` (`test` would keep a position between calls).
    expect(ORGANIZATION_CODE_PATTERN.flags).toBe("");
  });

  it("accepts a well-shaped code, every time it is asked", () => {
    expect(WELL_SHAPED).toHaveLength(12);
    expect(ORGANIZATION_CODE_PATTERN.test(WELL_SHAPED)).toBe(true);
    expect(ORGANIZATION_CODE_PATTERN.test(WELL_SHAPED)).toBe(true);
  });

  it.each([
    ["11 characters", WELL_SHAPED.slice(0, 11)],
    ["13 characters", WELL_SHAPED + "b"],
    ["empty", ""],
    ["an uppercase letter", "B" + WELL_SHAPED.slice(1)],
    ["all uppercase", WELL_SHAPED.toUpperCase()],
    ["a vowel", "a" + WELL_SHAPED.slice(1)],
    ["y", "y" + WELL_SHAPED.slice(1)],
    ["l", WELL_SHAPED.slice(0, 11) + "l"],
    ["the digit 0", "0" + WELL_SHAPED.slice(1)],
    ["the digit 1", WELL_SHAPED.slice(0, 5) + "1" + WELL_SHAPED.slice(6)],
    ["the digit 3", "3" + WELL_SHAPED.slice(1)],
    ["the digit 4", WELL_SHAPED.slice(0, 11) + "4"],
    ["a trailing newline", WELL_SHAPED + "\n"],
    ["a leading newline", "\n" + WELL_SHAPED],
    ["a newline in place of a symbol", WELL_SHAPED.slice(0, 11) + "\n"],
    ["a trailing space", WELL_SHAPED + " "],
    ["a leading space", " " + WELL_SHAPED],
    ["a space inside", WELL_SHAPED.slice(0, 6) + " " + WELL_SHAPED.slice(7)],
    ["a tab", WELL_SHAPED.slice(0, 11) + "\t"],
    ["a hyphen", WELL_SHAPED.slice(0, 6) + "-" + WELL_SHAPED.slice(7)],
    ["a slash", WELL_SHAPED.slice(0, 6) + "/" + WELL_SHAPED.slice(7)],
    ["a percent escape of a symbol", "%62" + WELL_SHAPED.slice(1)],
    ["a full-width letter", "\uff42" + WELL_SHAPED.slice(1)],
    ["two codes on two lines", `${WELL_SHAPED}\n${WELL_SHAPED}`],
  ])("refuses %s", (_name, value) => {
    expect(ORGANIZATION_CODE_PATTERN.test(value)).toBe(false);
  });
});

describe("generateOrganizationCode", () => {
  it("returns 12 symbols of the alphabet, well shaped", () => {
    for (let i = 0; i < 1000; i++) {
      const code = generateOrganizationCode();
      expect(code).toHaveLength(ORGANIZATION_CODE_LENGTH);
      expect(ORGANIZATION_CODE_PATTERN.test(code)).toBe(true);
    }
  });

  it("draws each symbol with crypto.randomInt bounded by the alphabet, so no draw is reduced by a remainder", () => {
    // Indexes 24, 23, 22, ...: the code must be the alphabet read backwards.
    let index = ORGANIZATION_CODE_ALPHABET.length;
    draws.next = () => --index;
    const code = generateOrganizationCode();
    expect(code).toBe([...ORGANIZATION_CODE_ALPHABET].reverse().join("").slice(0, ORGANIZATION_CODE_LENGTH));
    expect(draws.bounds).toEqual(Array(ORGANIZATION_CODE_LENGTH).fill(ORGANIZATION_CODE_ALPHABET.length));
  });

  it("uses every symbol at every position, each about as often as the others", () => {
    const samples = 50_000;
    const total = new Map<string, number>();
    const byPosition = Array.from({ length: ORGANIZATION_CODE_LENGTH }, () => new Set<string>());
    for (let i = 0; i < samples; i++) {
      const code = generateOrganizationCode();
      for (let p = 0; p < code.length; p++) {
        total.set(code[p], (total.get(code[p]) ?? 0) + 1);
        byPosition[p].add(code[p]);
      }
    }
    // Every symbol appears, and no position is constant: each position saw
    // all 25.
    expect([...total.keys()].sort().join("")).toBe([...ORGANIZATION_CODE_ALPHABET].sort().join(""));
    for (const seen of byPosition) expect(seen.size).toBe(ORGANIZATION_CODE_ALPHABET.length);
    // 600,000 draws, 24,000 expected a symbol, standard deviation about 152.
    // Four percent either way is more than six of those, so a fair source
    // does not fail this; a byte reduced modulo 25 puts its first six symbols
    // seven percent high and does.
    const expected = (samples * ORGANIZATION_CODE_LENGTH) / ORGANIZATION_CODE_ALPHABET.length;
    for (const [symbol, count] of total) {
      expect(Math.abs(count - expected) / expected, symbol).toBeLessThan(0.04);
    }
  });

  it("does not repeat itself", () => {
    const codes = new Set(Array.from({ length: 10_000 }, () => generateOrganizationCode()));
    expect(codes.size).toBe(10_000);
  });
});
