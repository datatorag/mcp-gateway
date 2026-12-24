import { describe, expect, it } from "vitest";
import { MAX_RESPONSE_SIZE, jsonResponse, jsonWithin, type SizeCut } from "./response.js";

/* The size limit on one answer. Under it an answer is the indented JSON of
 * its data, byte for byte. Over it the answer is still one JSON text that
 * parses, shortened in the way its tool named, and it says what was left out
 * under `size_cut`.
 *
 * Each shape is shown once at the real limit. Where a cut can land is walked
 * at small limits through `jsonWithin`: over runs of limits one character
 * apart, each run longer than the longest character or escape, so every
 * offset inside one is tried. */

type Obj = Record<string, unknown>;
const textOf = (res: { content: Array<{ text: string }> }) => res.content[0].text;
const pretty = (data: unknown) => JSON.stringify(data, null, 2);

const LIST: SizeCut = { list: (kept) => `rest words for ${kept} kept` };
const TEXT: SizeCut = { text: "markdown", rest: "Nothing reads the rest." };

/** A list answer's rows, each row's text `chars` characters of `fill`. */
const rows = (count: number, chars: number, fill = "x") =>
  Array.from({ length: count }, (_, i) => ({ id: `row-${i}`, text: fill.repeat(Math.ceil(chars / fill.length)) }));

/** A page answer, in the key order notion_get_page writes. */
const page = (markdown: string): Obj => ({
  id: "p1",
  title: "A long page",
  properties: { Status: "Done" },
  markdown,
  truncated: false,
  unknown_block_ids: ["b1"],
});

/** A string that ends in half of a surrogate pair. */
const endsInHalfAPair = (s: string) => /[\uD800-\uDBFF]$/.test(s);
/** A lone surrogate, as JSON.stringify writes one. */
const LONE_SURROGATE_ESCAPE = /\\ud[89a-f][0-9a-f]{2}/i;

/** What a string can be full of, each one a different length as JSON text:
 * a surrogate pair, a two-character escape, a six-character escape, an
 * escaped backslash, a backslash before a quote, and a mix. */
const FILLS = ["😀", "\n", "\u0001", "\\", '\\"', 'a😀"\\\n\u0001\t日'];
/** `fill` repeated until it is at least `jsonChars` characters as JSON text. */
const filled = (fill: string, jsonChars: number) => fill.repeat(Math.ceil(jsonChars / (JSON.stringify(fill).length - 2)));
/** Two runs of 64 limits one character apart, from `low` and up to `whole`,
 * the length of the answer uncut. The mixed fill is 18 characters as JSON,
 * the longest thing here a cut could land inside. */
const limitsBetween = (low: number, whole: number) => [
  ...Array.from({ length: 64 }, (_, i) => low + i),
  ...Array.from({ length: 64 }, (_, i) => whole - 64 + i),
];

describe("an answer under the size limit", () => {
  const SMALL: unknown[] = [
    { results: [], has_more: false, next_cursor: null },
    { results: rows(3, 40), has_more: true, next_cursor: "400b91cc-091d-81dd-9aff-d24496f00f40" },
    page('Line one\n"quoted" \\ back\tslash \u0001 😀 日本語'),
    { id: "x", deleted: true },
    [1, 2, 3],
    "plain",
  ];

  it("is the indented JSON of its data, byte for byte, with or without a way to shorten it", () => {
    for (const data of SMALL) {
      expect(textOf(jsonResponse(data))).toBe(pretty(data));
      expect(textOf(jsonResponse(data, LIST))).toBe(pretty(data));
      expect(textOf(jsonResponse(data, TEXT))).toBe(pretty(data));
    }
  });

  it("an answer of exactly the limit is unchanged, and one character more is shortened", () => {
    const sized = (chars: number) => {
      const base = pretty({ results: rows(1, 0), has_more: false, next_cursor: null }).length;
      return { results: rows(1, chars - base), has_more: false, next_cursor: null };
    };
    const atLimit = sized(MAX_RESPONSE_SIZE);
    expect(pretty(atLimit).length).toBe(MAX_RESPONSE_SIZE);
    expect(textOf(jsonResponse(atLimit, LIST))).toBe(pretty(atLimit));
    expect(textOf(jsonResponse(atLimit))).toBe(pretty(atLimit));

    const over = sized(MAX_RESPONSE_SIZE + 1);
    expect(pretty(over).length).toBe(MAX_RESPONSE_SIZE + 1);
    const out = JSON.parse(textOf(jsonResponse(over, LIST)));
    expect(out).toHaveProperty("size_cut");
  });
});

describe("a list answer over the size limit", () => {
  const data = {
    results: rows(100, 12_000),
    has_more: true,
    next_cursor: "400b91cc-091d-81dd-9aff-d24496f00f40",
    total_count: 250,
  };

  it("parses, keeps its keys and their types, and holds the leading results that fit", () => {
    expect(pretty(data).length).toBeGreaterThan(MAX_RESPONSE_SIZE);
    const text = textOf(jsonResponse(data, LIST));
    expect(text.length).toBeLessThanOrEqual(MAX_RESPONSE_SIZE);
    const out = JSON.parse(text);

    expect(Object.keys(out)).toEqual(["results", "has_more", "next_cursor", "total_count", "size_cut"]);
    expect(Array.isArray(out.results)).toBe(true);
    expect(out.results.length).toBeGreaterThan(0);
    expect(out.results.length).toBeLessThan(100);
    expect(out.results).toEqual(data.results.slice(0, out.results.length));
    expect(typeof out.has_more).toBe("boolean");
    expect(out.total_count).toBe(250);
    // One more result would not have fit.
    const oneMore = { ...out, results: data.results.slice(0, out.results.length + 1) };
    expect(pretty(oneMore).length).toBeGreaterThan(MAX_RESPONSE_SIZE);
  });

  it("says how many results were left out, that the cursor does not reach them, and how they are read", () => {
    const out = JSON.parse(textOf(jsonResponse(data, LIST)));
    const kept = out.results.length;
    expect(out.has_more).toBe(true);
    // Notion's cursor starts after all 100, so it is not handed on.
    expect(out.next_cursor).toBeNull();
    expect(out.size_cut).toEqual({
      results_left_out: 100 - kept,
      note:
        `This answer was over the size limit of one answer (900,000 characters), so the last ${100 - kept} of 100 results were left out. ` +
        "next_cursor is null because the cursor Notion gave starts after the results left out and would skip them. " +
        `rest words for ${kept} kept`,
    });
  });

  it("a last page that is cut says has_more, and says nothing of a cursor Notion did not give", () => {
    const last = { results: rows(100, 12_000), has_more: false, next_cursor: null };
    const out = JSON.parse(textOf(jsonResponse(last, LIST)));
    expect(out.has_more).toBe(true);
    expect(out.next_cursor).toBeNull();
    expect(out.size_cut.results_left_out).toBe(100 - out.results.length);
    expect(out.size_cut.note).not.toMatch(/cursor Notion gave/);
  });

  it("when the first result alone is over the limit, the list is empty and says so", () => {
    const giant = { results: rows(3, MAX_RESPONSE_SIZE), has_more: false, next_cursor: null };
    const text = textOf(jsonResponse(giant, LIST));
    expect(text.length).toBeLessThanOrEqual(MAX_RESPONSE_SIZE);
    const out = JSON.parse(text);
    expect(out.results).toEqual([]);
    expect(out.has_more).toBe(true);
    expect(out.size_cut).toEqual({
      results_left_out: 3,
      note: "This answer was over the size limit of one answer (900,000 characters), so all 3 results were left out. rest words for 0 kept",
    });
  });

  it("across limits, the results kept are whole, the count is right, and one more would not fit", () => {
    for (const fill of FILLS) {
      const results = Array.from({ length: 12 }, (_, i) => ({ id: `row-${i}`, text: filled(fill, 60) }));
      const list = { results, has_more: true, next_cursor: "c" };
      const whole = pretty(list).length;
      // Every third limit from the smallest that holds an empty list, so the
      // count kept runs from none to all but one.
      for (let limit = 500; limit < whole; limit += 3) {
        const text = jsonWithin(limit, list, LIST);
        expect(text.length).toBeLessThanOrEqual(limit);
        expect(text).not.toMatch(LONE_SURROGATE_ESCAPE);
        const out = JSON.parse(text);
        const kept = out.results.length;
        expect(kept).toBeLessThan(12);
        expect(out.results).toEqual(list.results.slice(0, kept));
        expect(out.has_more).toBe(true);
        expect(out.next_cursor).toBeNull();
        expect(out.size_cut.results_left_out).toBe(12 - kept);
        // One more result would not have fit. The margin is for the note,
        // whose words and digits change with the count kept.
        expect(pretty({ ...out, results: list.results.slice(0, kept + 1) }).length).toBeGreaterThan(limit - 16);
      }
    }
  });
});

describe("a single document over the size limit", () => {
  it("parses, keeps its keys and their types, holds the leading markdown, and says it was cut", () => {
    const markdown = 'A paragraph of the page, with a "quote" and 😀.\n'.repeat(30_000);
    const data = page(markdown);
    expect(pretty(data).length).toBeGreaterThan(MAX_RESPONSE_SIZE);
    const text = textOf(jsonResponse(data, TEXT));
    expect(text.length).toBeLessThanOrEqual(MAX_RESPONSE_SIZE);
    const out = JSON.parse(text);

    expect(Object.keys(out)).toEqual(["id", "title", "properties", "markdown", "truncated", "unknown_block_ids", "size_cut"]);
    expect(typeof out.markdown).toBe("string");
    expect(out.markdown.length).toBeGreaterThan(500_000);
    expect(markdown.startsWith(out.markdown)).toBe(true);
    expect(out.truncated).toBe(true);
    expect(out.unknown_block_ids).toEqual(["b1"]);
    expect(out.properties).toEqual({ Status: "Done" });
    const left = markdown.length - out.markdown.length;
    expect(out.size_cut).toEqual({
      characters_left_out: left,
      note: `This answer was over the size limit of one answer (900,000 characters), so the last ${left.toLocaleString("en-US")} of ${markdown.length.toLocaleString("en-US")} characters of markdown were left out, and truncated is true. Nothing reads the rest.`,
    });
    // The room is used: the answer ends within a few characters of the limit.
    expect(text.length).toBeGreaterThan(MAX_RESPONSE_SIZE - 16);
  });

  it("wherever the limit falls, the markdown kept is a whole opening of the page: no half character, no half escape", () => {
    for (const fill of FILLS) {
      const markdown = filled(fill, 1_200);
      const data = page(markdown);
      const whole = pretty(data).length;
      for (const limit of limitsBetween(600, whole)) {
        const text = jsonWithin(limit, data, TEXT);
        expect(text.length).toBeLessThanOrEqual(limit);
        // A cut inside a surrogate pair would be written as a lone surrogate.
        expect(text).not.toMatch(LONE_SURROGATE_ESCAPE);
        // A cut inside an escape would not parse, or would not read back.
        const out = JSON.parse(text);
        expect(Object.keys(out)).toEqual(["id", "title", "properties", "markdown", "truncated", "unknown_block_ids", "size_cut"]);
        expect(markdown.startsWith(out.markdown)).toBe(true);
        expect(endsInHalfAPair(out.markdown)).toBe(false);
        expect(out.truncated).toBe(true);
        expect(out.size_cut.characters_left_out).toBe(markdown.length - out.markdown.length);
        // The room is used: what is given up is less than one more character
        // of the fill, plus the digits the counts can change by.
        expect(text.length).toBeGreaterThan(limit - 16);
      }
    }
  });

  it("markdown of emoji gives up less than one emoji of room", () => {
    const markdown = "😀".repeat(1_500);
    const data = page(markdown);
    // Across these limits the count left out keeps its four digits, so the
    // note is the same length and only the markdown decides what fits.
    for (let limit = 600; limit < 664; limit++) {
      const out = JSON.parse(jsonWithin(limit, data, TEXT));
      expect(out.markdown.length % 2).toBe(0);
      expect(pretty({ ...out, markdown: markdown.slice(0, out.markdown.length + 2) }).length).toBeGreaterThan(limit);
    }
  });

  it("a document whose other fields are over the limit on their own falls back to its leading text", () => {
    const data = { ...page("short"), properties: { Notes: "x".repeat(MAX_RESPONSE_SIZE) } };
    const out = JSON.parse(textOf(jsonResponse(data, TEXT)));
    expect(Object.keys(out)).toEqual(["truncated", "size_cut", "leading_text"]);
  });
});

describe("any other answer over the size limit", () => {
  const data = { id: "db1", data_sources: rows(40, 30_000) };

  it("is an object that says it was cut and carries the leading text of the answer", () => {
    const whole = pretty(data);
    const text = textOf(jsonResponse(data));
    expect(text.length).toBeLessThanOrEqual(MAX_RESPONSE_SIZE);
    const out = JSON.parse(text);
    expect(Object.keys(out)).toEqual(["truncated", "size_cut", "leading_text"]);
    expect(out.truncated).toBe(true);
    expect(typeof out.leading_text).toBe("string");
    expect(out.leading_text.length).toBeGreaterThan(500_000);
    expect(whole.startsWith(out.leading_text)).toBe(true);
    const left = whole.length - out.leading_text.length;
    expect(out.size_cut).toEqual({
      characters_left_out: left,
      note: `This answer was over the size limit of one answer (900,000 characters) and is given as text instead: leading_text is the opening of the answer's JSON, which does not parse on its own. The last ${left.toLocaleString("en-US")} of ${whole.length.toLocaleString("en-US")} characters were left out.`,
    });
  });

  it("a way to shorten that does not fit the data falls back to the same shape", () => {
    // No results list, and no markdown string.
    for (const cut of [LIST, TEXT]) {
      const out = JSON.parse(textOf(jsonResponse(data, cut)));
      expect(Object.keys(out)).toEqual(["truncated", "size_cut", "leading_text"]);
    }
    const array = JSON.parse(textOf(jsonResponse(rows(40, 30_000), LIST)));
    expect(array.truncated).toBe(true);
  });

  it("wherever the limit falls, the leading text ends on a whole character and on a whole escape of the answer's own JSON", () => {
    const OPENING = '"text": "';
    for (const fill of FILLS) {
      const answer = { id: "a", text: filled(fill, 1_200) };
      const whole = pretty(answer);
      const valueStart = whole.indexOf(OPENING) + OPENING.length;
      for (const limit of limitsBetween(600, whole.length)) {
        const text = jsonWithin(limit, answer);
        expect(text.length).toBeLessThanOrEqual(limit);
        expect(text).not.toMatch(LONE_SURROGATE_ESCAPE);
        const out = JSON.parse(text);
        const leading: string = out.leading_text;
        expect(whole.startsWith(leading)).toBe(true);
        expect(endsInHalfAPair(leading)).toBe(false);
        expect(out.size_cut.characters_left_out).toBe(whole.length - leading.length);
        // The cut is inside the long value. Its text so far, closed with a
        // quote, reads back as a string only when no escape is left half
        // written, and that string is the opening of the value.
        expect(leading.length).toBeGreaterThan(valueStart);
        const value: string = JSON.parse(`"${leading.slice(valueStart)}"`);
        expect(answer.text.startsWith(value)).toBe(true);
        expect(endsInHalfAPair(value)).toBe(false);
      }
    }
  });
});
