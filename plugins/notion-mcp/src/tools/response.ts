/** The size limit on one answer's text, in characters. */
export const MAX_RESPONSE_SIZE = 900_000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** How an answer over the size limit is shortened, named by the tool that
 * builds it. An answer with none, or one it cannot bring under the limit, is
 * given as its leading text (`leadingText`).
 *
 *   list   a `{results, has_more, next_cursor}` answer: the trailing results
 *          are left out. `list(kept)` is the sentence on how they are read,
 *          given how many results were kept.
 *   text   an answer with one long string under this key and a `truncated`
 *          flag: the end of the string is left out and `truncated` is set.
 *          `rest` is the sentence on whether anything reads that end. */
export type SizeCut = { list: (kept: number) => string } | { text: string; rest: string };

const toJson = (data: unknown): string => JSON.stringify(data, null, 2);
const count = (n: number): string => n.toLocaleString("en-US");
const over = (limit: number): string => `This answer was over the size limit of one answer (${count(limit)} characters)`;

/** An answer as indented JSON. Under the size limit that is all it is. Over
 * it, the answer is still one JSON text that parses: shortened the way `cut`
 * names, with what was left out said under an added `size_cut` key, and
 * never longer than the limit. */
export function jsonResponse(data: unknown, cut?: SizeCut) {
  return textResponse(jsonWithin(MAX_RESPONSE_SIZE, data, cut));
}

export function textResponse(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

/** The text `jsonResponse` gives, for a limit of `limit` characters. The
 * limit is an argument so a test can walk every place a cut can land at a
 * small one; the tools all answer at MAX_RESPONSE_SIZE. */
export function jsonWithin(limit: number, data: unknown, cut?: SizeCut): string {
  const whole = toJson(data);
  if (whole.length <= limit) return whole;
  const shortened =
    isObj(data) && cut ? ("list" in cut ? cutList(limit, data, cut.list) : cutText(limit, data, cut.text, cut.rest)) : null;
  return toJson(shortened ?? leadingText(limit, whole));
}

/** The largest count from 0 to `max` at which `holds` is true, or -1 for
 * none. `holds` is taken to be true up to some count and false past it. */
function largest(max: number, holds: (count: number) => boolean): number {
  let low = 0;
  let high = max;
  let best = -1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (holds(mid)) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/** A list answer with as many leading results as fit. `has_more` is true,
 * because results exist that this answer does not hold. `next_cursor` is
 * null: Notion's cursor starts after every result it sent, the ones left out
 * included, so handing it on would skip them. */
function cutList(limit: number, data: Obj, rest: (kept: number) => string): Obj | null {
  const all = data.results;
  if (!Array.isArray(all) || !("has_more" in data) || !("next_cursor" in data)) return null;
  const hadCursor = typeof data.next_cursor === "string";
  const shortened = (kept: number): Obj => {
    const left = all.length - kept;
    const which =
      kept > 0
        ? `the last ${count(left)} of ${count(all.length)} results were left out`
        : all.length === 1
          ? "its one result was left out"
          : `all ${count(all.length)} results were left out`;
    return {
      ...data,
      results: all.slice(0, kept),
      has_more: true,
      next_cursor: null,
      size_cut: {
        results_left_out: left,
        note:
          `${over(limit)}, so ${which}. ` +
          (hadCursor ? "next_cursor is null because the cursor Notion gave starts after the results left out and would skip them. " : "") +
          rest(kept),
      },
    };
  };
  const kept = largest(all.length - 1, (n) => toJson(shortened(n)).length <= limit);
  return kept < 0 ? null : shortened(kept);
}

/** An answer with the leading part of one long string, as much as fits, and
 * `truncated` true: the field that already says the string is not whole. */
function cutText(limit: number, data: Obj, key: string, rest: string): Obj | null {
  const value = data[key];
  if (typeof value !== "string" || typeof data.truncated !== "boolean") return null;
  const shortened = (units: number): Obj => {
    const kept = wholeCharacters(value, units);
    const left = value.length - kept;
    return {
      ...data,
      [key]: value.slice(0, kept),
      truncated: true,
      size_cut: {
        characters_left_out: left,
        note: `${over(limit)}, so the last ${count(left)} of ${count(value.length)} characters of ${key} were left out, and truncated is true. ${rest}`,
      },
    };
  };
  // A character is at least one character of JSON, so no more than `limit` fit.
  const kept = largest(Math.min(value.length - 1, limit), (n) => toJson(shortened(n)).length <= limit);
  return kept < 0 ? null : shortened(kept);
}

/** The answer of last resort: an object that says it was cut and carries the
 * opening of the answer's JSON as a string. That opening does not parse on
 * its own; the object around it does. */
function leadingText(limit: number, whole: string): Obj {
  const shortened = (units: number): Obj => {
    const kept = wholeEscapes(whole, wholeCharacters(whole, units));
    const left = whole.length - kept;
    return {
      truncated: true,
      size_cut: {
        characters_left_out: left,
        note: `${over(limit)} and is given as text instead: leading_text is the opening of the answer's JSON, which does not parse on its own. The last ${count(left)} of ${count(whole.length)} characters were left out.`,
      },
      leading_text: whole.slice(0, kept),
    };
  };
  return shortened(Math.max(0, largest(limit, (n) => toJson(shortened(n)).length <= limit)));
}

/** `units`, or one less when that many would end between the two halves of
 * a surrogate pair, so a cut never leaves half a character. */
function wholeCharacters(text: string, units: number): number {
  const before = text.charCodeAt(units - 1);
  const after = text.charCodeAt(units);
  const splitsPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  return splitsPair ? units - 1 : units;
}

/** How many backslashes sit directly before `at`. An odd run ends in a
 * backslash that starts an escape; an even run is escaped backslashes. */
function backslashesBefore(json: string, at: number): number {
  let run = 0;
  while (at - run - 1 >= 0 && json[at - run - 1] === "\\") run++;
  return run;
}

/** `at`, or the start of the escape it falls inside. In JSON text a
 * backslash starts an escape of two characters (`\n`, `\"`, `\\`) or of six
 * (`\u0001`), so a cut after the backslash or among the hex digits moves
 * back to before the backslash. */
function wholeEscapes(json: string, at: number): number {
  if (backslashesBefore(json, at) % 2 === 1) return at - 1;
  for (let digits = 0; digits <= 3; digits++) {
    const u = at - 1 - digits;
    if (u < 1 || json[u] !== "u" || !/^[0-9a-fA-F]*$/.test(json.slice(u + 1, at))) continue;
    if (backslashesBefore(json, u) % 2 === 1) return u - 1;
  }
  return at;
}
