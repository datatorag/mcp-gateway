import { describe, it, expect } from "vitest";
import { capStoredErrorMessage } from "./usage/write";
import { redactErrorMessage, scrubSensitiveText } from "./usage/redact";
import { refusedInSkillFile } from "./secret-patterns";
import { LIMITS } from "./skills/catalogue-store";

/* An error message is text a provider or a client chose, and both sinks run
 * every pattern over it on the tool call's tail; a skill file is text a user
 * chose. The worst cases below are the inputs that made a pattern rescan a
 * long run from every position. The bound is generous so a slow machine does
 * not flake; the slow forms took many seconds. */

const SIZE = 200_000;
const BOUND_MS = 1000;
/** Under the sinks' scan bound (8,000 and 8,192 characters). */
const RUN = 7_900;
/** A skill file's size limit (`LIMITS.source` in catalogue-store.ts). */
const SKILL_SOURCE_LIMIT = 32_768;

/** One unbroken run of `unit`, `length` characters long. */
function unbroken(unit: string, length: number): string {
  return unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
}

/** `SIZE` characters of `unit` in runs just under the sinks' scan bound,
 * separated by spaces. A run made only of token characters that crosses the
 * bound is dropped whole before any pattern sees it, so an unbroken input
 * would measure nothing; this keeps a whole adversarial run in front of every
 * pattern in every sink. */
function sinkInput(unit: string): string {
  return `${unbroken(unit, RUN)} `.repeat(Math.ceil(SIZE / (RUN + 1))).slice(0, SIZE);
}

const SCHEME = ["postgres", "://"].join("");

/** Each case is one unit, repeated. */
const WORST_CASES: Record<string, string> = {
  "a JSON web token prefix, repeated": "eyJ-",
  "a JSON web token header start every twenty characters": ["eyJ", "a".repeat(17), "-"].join(""),
  "a JSON web token header start every nineteen characters": ["eyJ", "a".repeat(15), "-"].join(""),
  "a JSON web token header and dot, repeated, no second dot": ["-eyJ", "a".repeat(20), "."].join(""),
  "a connection string scheme, repeated": SCHEME,
  "a connection string scheme and user, repeated": [SCHEME, "a:"].join(""),
  "a connection string scheme with an at sign in the user, repeated": [SCHEME, "a@b:"].join(""),
  "one long word with no at sign (the email rule)": "a",
  "a Slack app token prefix, repeated": ["xa", "pp-"].join(""),
  "a Brevo SMTP key prefix, repeated": ["xsmtp", "sib-"].join(""),
  "a legacy Notion token prefix, repeated": ["sec", "ret_"].join(""),
  "a Google API key prefix with a dash, repeated": ["AI", "za-"].join(""),
  "an Anthropic key prefix, repeated": ["sk-", "ant-"].join(""),
};

const SINKS: Record<string, (text: string) => unknown> = {
  "the stored message": capStoredErrorMessage,
  "the analytics message": redactErrorMessage,
  "the evidence scrub": scrubSensitiveText,
};

function elapsedMs(run: () => unknown): number {
  const start = performance.now();
  run();
  return performance.now() - start;
}

describe("every sink and the skill check stay fast on worst cases", () => {
  for (const [caseName, unit] of Object.entries(WORST_CASES)) {
    const input = sinkInput(unit);
    for (const [sinkName, sink] of Object.entries(SINKS)) {
      it(`${sinkName}, 200k: ${caseName}`, () => {
        const ms = elapsedMs(() => sink(input));
        expect(ms, `${Math.round(ms)} ms`).toBeLessThan(BOUND_MS);
      });
    }

    it(`the skill secret check, one unbroken run at its size limit: ${caseName}`, () => {
      const source = unbroken(unit, SKILL_SOURCE_LIMIT);
      const ms = elapsedMs(() => refusedInSkillFile(source));
      expect(ms, `${Math.round(ms)} ms`).toBeLessThan(BOUND_MS);
    });
  }

  // A quoted run the scan cut leaves open is decided by looking past the cut
  // for its closing quote: one linear scan, and an exact measure only when
  // the rest is at most 4 KB.
  const OPEN_QUOTE_CASES: Record<string, string> = {
    "one unclosed quote, then a long run of letters": ['Invalid value "', "a".repeat(SIZE)].join(""),
    "one unclosed quote, then long prose": ['Invalid value "', "lorem ipsum ".repeat(SIZE / 12)].join(""),
    "a quote closed at the very end of 200k": ['Invalid value "', "lorem ipsum ".repeat(SIZE / 12), '" for body'].join(""),
    "a quote closed under 4 KB past the cut, over a long word (measured exactly)": [
      'Invalid value "',
      "lorem ipsum ".repeat(700),
      "a".repeat(3_700),
      '" for body',
      " tail".repeat(SIZE / 5),
    ].join(""),
  };
  for (const [caseName, input] of Object.entries(OPEN_QUOTE_CASES)) {
    for (const [sinkName, sink] of Object.entries(SINKS)) {
      it(`${sinkName}: ${caseName}`, () => {
        const ms = elapsedMs(() => sink(input));
        expect(ms, `${Math.round(ms)} ms`).toBeLessThan(BOUND_MS);
      });
    }
  }

  it("names the skill file's real size limit", () => {
    expect(LIMITS.source).toBe(SKILL_SOURCE_LIMIT);
  });
});
