import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

/**
 * What our pages say is kept of a tool call's arguments (SCRUM-520). Every
 * call records the NAMES of its top-level arguments and never their values,
 * so two claims are false and either one on a page is a defect:
 *
 * - that arguments are not recorded at all ("we do not store the arguments",
 *   "argument names are not recorded"), which was true until SCRUM-520;
 * - that argument values are recorded.
 *
 * Keyed to the shape of the clause, not to a phrase, for the reason
 * retention-claims.test.ts gives: a guard keyed to one wording misses the
 * same claim in another. A clause that denies keeping arguments must name
 * VALUES as what is not kept; a clause that says argument values are kept
 * must deny it.
 *
 * Scope: the privacy policy and the docs, the pages that state what we keep
 * today. Blog posts and changelog entries are dated writing and are corrected
 * with a visible note, by hand, not by this guard.
 */

const ROOT = process.cwd();
const PRIVACY = "src/app/privacy/page.tsx";
/** The pages that describe a usage record, each of which must say what is
 * recorded of the arguments. */
const STATEMENT_PAGES = [PRIVACY, "content/docs/security.md", "content/docs/usage.md"];

/** Clauses of a page as a reader sees them: tags dropped, whitespace and
 * YAML wrapping folded, split at sentence and clause punctuation. */
function clauses(text: string): string[] {
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .split(/[.,;:()!?]/)
    .map((c) => c.trim())
    .filter(Boolean);
}

const KEEP_VERB = "(?:record|recorded|records|store|stored|stores|log|logged|kept|keeps?|holds?)";
const DENY_BEFORE = /\b(?:no|not|never|without)\b.{0,40}\barguments?\b/i;
const DENY_AFTER = new RegExp(`\\barguments?\\b.{0,40}\\b(?:not|never)\\b.{0,20}\\b${KEEP_VERB}\\b`, "i");
const VALUES = /\bvalues?\b/i;
const ARGUMENT_VALUES = /\b(?:argument values?|values? of (?:the|its|their) arguments)\b/i;
const KEPT = new RegExp(`\\b${KEEP_VERB}\\b`, "i");
const DENIES = /\b(?:no|not|never|without)\b/i;

/** A clause that says arguments are not kept, without naming values as what
 * is not kept. A denial before the word counts only beside a keeping verb or
 * the response it is always paired with ("no arguments or response bodies"),
 * so "there is no next-page argument" about an API is not a claim. */
function deniesArguments(c: string): boolean {
  if (VALUES.test(c)) return false;
  return DENY_AFTER.test(c) || (DENY_BEFORE.test(c) && (KEPT.test(c) || /\bresponses?\b/i.test(c)));
}

/** A clause that says argument values are kept. */
function keepsValues(c: string): boolean {
  return ARGUMENT_VALUES.test(c) && KEPT.test(c) && !DENIES.test(c);
}

function filesToScan(): string[] {
  const docs = readdirSync(path.join(ROOT, "content/docs"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => path.join("content/docs", f));
  return [PRIVACY, ...docs];
}

const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("what the pages say is kept of a tool call's arguments", () => {
  it("scans the privacy policy and the docs", () => {
    expect(filesToScan()).toContain(PRIVACY);
    expect(filesToScan().length).toBeGreaterThan(10);
  });

  it("the two rules catch the false claims and pass the true ones", () => {
    // The sentences this guard exists for, so the rules are proven against
    // what they judge rather than assumed. Every one of the first list stood
    // on a page before SCRUM-520.
    for (const old of [
      "We do not store the arguments or the response body in these records.",
      "The tool name, provider, outcome, latency and response size, plus the connected account. Arguments and response bodies are not recorded.",
      "We log when a call happened but not what it did, and arguments and responses are never stored.",
      "They do not store request arguments or response bodies.",
      "a usage record for each call (no arguments or response bodies)",
      "Argument names are not recorded.",
    ]) {
      expect(clauses(old).some(deniesArguments), old).toBe(true);
    }
    expect(clauses("Argument values are recorded for each call.").some(keepsValues)).toBe(true);
    for (const ok of [
      "Argument names are recorded, their values and response bodies are not.",
      "We do not store the values of the arguments or the response body in these records.",
      "It carries the names of its arguments, no argument values, and no response bodies.",
      "the names of the arguments it passed, never their values;",
      "the dashboard Agent does not take a `content` reference, because a chat keeps the arguments of every tool call.",
      "There is no next-page argument",
    ]) {
      expect(clauses(ok).some(deniesArguments), ok).toBe(false);
      expect(clauses(ok).some(keepsValues), ok).toBe(false);
    }
  });

  it("no page says arguments are not recorded, or that their values are", () => {
    const offenders: string[] = [];
    for (const rel of filesToScan()) {
      for (const c of clauses(read(rel))) {
        if (deniesArguments(c) || keepsValues(c)) offenders.push(`${rel}: ${c.slice(0, 160)}`);
      }
    }
    expect(offenders, offenders.join("\n")).toEqual([]);
  });

  it.each(STATEMENT_PAGES)("%s says names are recorded, undeclared ones too, and odd ones only counted", (rel) => {
    const text = clauses(read(rel)).join(" ");
    expect(text).toMatch(/(names of (the|its) arguments|argument names)/i);
    expect(text).toMatch(/does not declare is recorded too/);
    expect(text).toMatch(/does not look like a name .*is only counted/);
  });
});
