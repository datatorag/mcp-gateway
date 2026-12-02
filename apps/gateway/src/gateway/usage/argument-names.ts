/**
 * The names of a tool call's arguments (SCRUM-520), for every tool, never a
 * value.
 *
 * Only the top-level keys of the arguments object are read, `account`
 * included, as the caller sent them: nothing nested, no value. A key the tool
 * does not declare is kept, because it is what explains an "unknown argument"
 * refusal. But a key is the caller's own text, so it is stored only when it is
 * clearly shaped like a name; anything else (an email, a URL, a sentence, a
 * credential typed where a key belongs) is never written, only counted.
 *
 * A name is stored when ALL hold: it matches `NAME`, it is at most 64
 * characters, it has at most two digits, at most four capital letters, and no
 * underscore-separated part is longer than 24 characters. Measured on
 * production (2026-12-01): every real argument name has no digit, no capital,
 * at most 28 characters and parts of at most 13, so the rule affects none of
 * them (four capitals still allow a camelCase name), and it stops the random
 * runs of mixed case and digits a key or token is made of. What it cannot
 * stop: a short run of lowercase letters, which looks like a word.
 *
 * The result is the sorted, deduplicated names, at most 32, then the markers
 * "+N more" (names past the cap) and "+N invalid" (keys not stored), joined
 * with commas: "account,query,+2 invalid". Null when the call passed nothing
 * or its arguments are not a plain object. The usage row and the `tool_call`
 * event carry the same string.
 *
 * gws_run's `paramNames` (gws-run-fields.ts) is a different field: the keys
 * inside its `params` and body, under its own rule.
 */

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const MAX_ARGUMENT_NAME_LEN = 64;
export const MAX_ARGUMENT_NAMES = 32;
const MAX_DIGITS = 2;
const MAX_CAPITALS = 4;
const MAX_PART_LEN = 24;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isStorableName(key: string): boolean {
  return (
    key.length <= MAX_ARGUMENT_NAME_LEN &&
    NAME.test(key) &&
    (key.match(/[0-9]/g)?.length ?? 0) <= MAX_DIGITS &&
    (key.match(/[A-Z]/g)?.length ?? 0) <= MAX_CAPITALS &&
    key.split("_").every((part) => part.length <= MAX_PART_LEN)
  );
}

export function argumentNames(args: unknown): string | null {
  if (!isPlainObject(args)) return null;
  const valid = new Set<string>();
  let invalid = 0;
  for (const key of Object.keys(args)) {
    if (isStorableName(key)) valid.add(key);
    else invalid++;
  }
  const sorted = [...valid].sort();
  const parts = sorted.slice(0, MAX_ARGUMENT_NAMES);
  if (sorted.length > MAX_ARGUMENT_NAMES) parts.push(`+${sorted.length - MAX_ARGUMENT_NAMES} more`);
  if (invalid > 0) parts.push(`+${invalid} invalid`);
  return parts.length > 0 ? parts.join(",") : null;
}
