import { describe, it, expect } from "vitest";
import { capStoredErrorMessage } from "./usage/write";
import { redactErrorMessage, scrubSensitiveText } from "./usage/redact";

/* An error message is text a provider or a client chose, and both sinks run
 * every pattern over it on the tool call's tail. The worst cases below are the
 * inputs that made a pattern rescan a long run from every position; at 200k
 * characters each finishes in tens of milliseconds. The bound is generous so a
 * slow machine does not flake; the slow form took many seconds. */

const SIZE = 200_000;
const BOUND_MS = 1000;

function fill(unit: string): string {
  return unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
}

const WORST_CASES: Record<string, string> = {
  "a JSON web token prefix, repeated": fill("eyJ-"),
  "a connection string scheme, repeated": fill(["postgres", "://"].join("")),
  "one long word with no at sign (the email rule)": fill("a"),
};

const SINKS: Record<string, (text: string) => unknown> = {
  "the stored message": capStoredErrorMessage,
  "the analytics message": redactErrorMessage,
  "the evidence scrub": scrubSensitiveText,
};

describe("every sink stays fast on a 200k worst case", () => {
  for (const [caseName, input] of Object.entries(WORST_CASES)) {
    for (const [sinkName, sink] of Object.entries(SINKS)) {
      it(`${sinkName}: ${caseName}`, () => {
        const start = performance.now();
        sink(input);
        const elapsed = performance.now() - start;
        expect(elapsed, `${Math.round(elapsed)} ms`).toBeLessThan(BOUND_MS);
      });
    }
  }
});
