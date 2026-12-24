import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../create-server.js";
import { GwsClient } from "../gws-client.js";
import { retryClock } from "../google-api/rate-limit-retry.js";
import { ANSWER_BUDGET, MAX_RESPONSE_SIZE } from "../tools/response.js";
import { NARROW, OVER, WIDE } from "./workbook.fixtures.test-helper.js";
import * as reader from "./workbook.js";
import {
  columnLetters,
  filledTab,
  serveWorkbook,
  valueRange,
  XLSX,
  GOOGLE_SHEET,
  type ModelSheet,
  type Sent,
} from "./workbook.sheets-api.test-helper.js";

/* GWS step 2, PR 3: the workbook reader. drive_read_file on a Google Sheet
 * or an Excel file returns every row and column of the tab that holds data,
 * names every tab with its grid and used range, reads another tab by name,
 * and pages rows; sheets_get_metadata gains each tab's used range; sheets_read
 * is unchanged.
 *
 * Driven through the MCP server the way the gateway calls it, against a
 * stand-in for the Sheets API (workbook.sheets-api.test-helper.ts) answering
 * values.get, values.batchGet, and spreadsheets.get from one model of each
 * workbook, so an old read and a new read see the same cells. */

const TOKEN = "fixture-bearer-not-a-real-token";
type Result = { isError?: boolean; content: Array<{ text: string }> };

async function call(name: string, args: Record<string, unknown>) {
  const server = createMcpServer(new GwsClient({ accessToken: TOKEN }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return (await mcp.callTool({ name, arguments: args })) as Result;
}
const body = (res: Result) => JSON.parse(res.content[0].text) as Record<string, any>;

beforeEach(() => {
  vi.spyOn(retryClock, "sleep").mockResolvedValue();
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function read(model: ModelSheet, args: Record<string, unknown> = {}, mime?: string) {
  const sent = serveWorkbook(model, mime);
  const res = await call("drive_read_file", { file_id: model.spreadsheetId, ...args });
  vi.restoreAllMocks();
  vi.spyOn(retryClock, "sleep").mockResolvedValue();
  return { res, sent };
}

/* ---------- origin/main's answers ---------- */

/** What origin/main answered for these fixtures, captured by running
 * origin/main's code against the same Sheets stand-in (verbatim strings; the
 * wide workbook's drive_read_file answer, 181 KB, by length and SHA-256). */
const MAIN = JSON.parse(readFileSync(new URL("./workbook.main-answers.fixture.json", import.meta.url), "utf8")) as {
  narrow_drive: string;
  narrow_xlsx: string;
  narrow_meta: string;
  narrow_read: string;
  narrow_read_ranges: string;
  wide_meta: string;
  wide_drive: { length: number; sha256: string };
  over_drive: { parts: number; first: { length: number; sha256: string }; second: string };
};

/** origin/main's drive_read_file on a workbook, as an oracle: values.get of
 * A1:Z1000 (the first visible tab), squared up, and its coverage, written
 * compact. Held equal to the captured answers below, so it is origin/main's
 * code's output and not a belief about it. */
function mainDrive(model: ModelSheet, fileId = model.spreadsheetId, mimeType = GOOGLE_SHEET) {
  const one = valueRange(model, "A1:Z1000");
  if ("error" in one) throw new Error(one.error);
  const values = (one.body.values as string[][] | undefined) ?? [];
  const width = values.reduce((m, r) => Math.max(m, r.length), 0);
  const content = values.map((r) => (r.length < width ? [...r, ...Array(width - r.length).fill("")] : r));
  const data = { fileId, name: model.title, mimeType, content };
  const at = model.tabs.findIndex((t) => !t.hidden && !t.object);
  const tab = model.tabs[at];
  const coverage = {
    complete: false,
    tabs: {
      total: model.tabs.length,
      returned: 1,
      not_returned: model.tabs.filter((_, i) => i !== at).map((t) => `${t.title}${t.hidden ? " (hidden)" : ""}`),
    },
    grid: { columns: tab.columns, rows: tab.rows, returned: one.body.range },
    truncated: false,
  };
  coverage.complete = model.tabs.length === 1 && tab.columns <= 26 && tab.rows <= 1000;
  return { data, text: JSON.stringify({ ...data, coverage }), dataLength: JSON.stringify(data).length };
}

/** The keys this change adds to a drive_read_file answer on a workbook made
 * the old way, as paths ([] is every item of a list). Removing them must
 * leave origin/main's answer byte for byte, and the answer may hold no key
 * outside origin/main's and these. */
const ADDED_DRIVE_KEYS = [
  "coverage.tab_list",
  "coverage.tab_list[].title",
  "coverage.tab_list[].hidden",
  "coverage.tab_list[].rows",
  "coverage.tab_list[].columns",
  "coverage.tab_list[].used",
  "coverage.rows",
  "coverage.rows.total",
  "coverage.rows.start_row",
  "coverage.rows.end_row",
  "coverage.rows.range",
  "coverage.rows.narrow",
  "coverage.rows.narrow.start_row",
  "coverage.rows.narrow.end_row",
  "coverage.next",
  "coverage.next.tab",
  "coverage.next.start_row",
  "coverage.also_returned",
  "coverage.rest_unread",
  "coverage.whole_tab",
] as const;
/** The key sheets_get_metadata adds to each tab, and its sentence when the
 * values read fails. */
const ADDED_META_KEYS = ["tabs[].used", "used_unavailable", "used_not_read"] as const;

/** Every key path in a JSON value; a list's items under `[]`. Content cells
 * are values, not keys, so `content` is not walked. */
function keyPaths(value: unknown, prefix = "", into = new Set<string>()): Set<string> {
  if (prefix === "content") return into;
  if (Array.isArray(value)) {
    for (const item of value) keyPaths(item, `${prefix}[]`, into);
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${key}` : key;
      into.add(path);
      keyPaths(child, path, into);
    }
  }
  return into;
}

function withoutKeys(answer: Record<string, any>, paths: readonly string[]) {
  const copy = structuredClone(answer);
  const drop = (node: any, parts: string[]) => {
    if (node === null || typeof node !== "object") return;
    const [head, ...rest] = parts;
    const list = head.endsWith("[]");
    const key = list ? head.slice(0, -2) : head;
    if (rest.length === 0 && !list) {
      delete node[key];
      return;
    }
    const next = node[key];
    if (list) for (const item of next ?? []) drop(item, rest);
    else drop(next, rest);
  };
  for (const path of paths) drop(copy, path.split("."));
  return copy;
}

function expectNoOtherKeys(now: Record<string, any>, before: Record<string, any>, added: readonly string[]) {
  const allowed = new Set([...keyPaths(before), ...added]);
  expect([...keyPaths(now)].filter((p) => !allowed.has(p))).toEqual([]);
}

/** The answer's data, the part the size cap sees: everything but coverage. */
const dataOf = (answer: Record<string, any>) => {
  const { coverage: _coverage, ...data } = answer;
  return data;
};

describe("the oracle is origin/main's code", () => {
  it("equals origin/main's captured answers, byte for byte, on both fixtures", () => {
    expect(mainDrive(NARROW).text).toBe(MAIN.narrow_drive);
    expect(mainDrive(NARROW, "wb-narrow-xlsx", XLSX).text).toBe(MAIN.narrow_xlsx);
    const wide = mainDrive(WIDE).text;
    expect(wide.length).toBe(MAIN.wide_drive.length);
    expect(createHash("sha256").update(wide).digest("hex")).toBe(MAIN.wide_drive.sha256);
  });
});

/* ---------- a call made the old way keeps the old answer ---------- */

describe("drive_read_file on a workbook, called the old way", () => {
  it("several tabs, a formula's result, a merged heading, and empty trailing rows and columns: origin/main's answer plus only the new keys, byte for byte", async () => {
    const { res } = await read(NARROW);
    expect(res.isError).toBeFalsy();
    expect(res.content).toHaveLength(1);
    const now = body(res);
    const before = JSON.parse(MAIN.narrow_drive);
    expect(JSON.stringify(withoutKeys(now, ADDED_DRIVE_KEYS))).toBe(JSON.stringify(before));
    expectNoOtherKeys(now, before, ADDED_DRIVE_KEYS);
    // The data is origin/main's byte for byte: every cell was inside A1:Z1000.
    expect(JSON.stringify(dataOf(now))).toBe(JSON.stringify(dataOf(before)));
    // Every tab named with its grid, and used only for the tab read; the
    // chart sheet has no grid.
    expect(now.coverage.tab_list).toEqual([
      { title: "Summary", hidden: false, rows: 1000, columns: 26, used: "Summary!A1:D6" },
      { title: "Q1 data", hidden: false, rows: 1000, columns: 26 },
      { title: "Hidden calc", hidden: true, rows: 100, columns: 5 },
      { title: "Chart1", hidden: false },
    ]);
    // The key check is not vacuous: a key inside an added one is caught.
    const hidden = structuredClone(now);
    hidden.coverage.tab_list[0].extra = 1;
    expect(() => expectNoOtherKeys(hidden, before, ADDED_DRIVE_KEYS)).toThrow();
  });

  it("an Excel file is read from its converted copy, the same way", async () => {
    const { res } = await read({ ...NARROW, spreadsheetId: "wb-narrow-xlsx" }, {}, XLSX);
    const now = body(res);
    expect(JSON.stringify(withoutKeys(now, ADDED_DRIVE_KEYS))).toBe(MAIN.narrow_xlsx);
  });

  it("a tab named like a cell and a tab with a quote in its name are quoted, the quote doubled", async () => {
    const model: ModelSheet = {
      spreadsheetId: "wb-q",
      title: "q",
      tabs: [
        { title: "Tab1", sheetId: 1, rows: 1000, columns: 26, cells: [["one"]] },
        { title: "Bob's", sheetId: 2, rows: 1000, columns: 26, cells: [["two"]] },
      ],
    };
    const first = await read(model);
    const values = (r: typeof first) => r.sent.filter((s) => s.url.pathname.includes("/values/")).map((s) => decodeURIComponent(s.url.pathname));
    // A default read of a grid inside A1:Z1000 is origin/main's read alone.
    expect(values(first)).toEqual(["/v4/spreadsheets/wb-q/values/A1:Z1000"]);
    expect(body(first.res).content).toEqual([["one"]]);
    expect(body(first.res).coverage.tab_list.map((t: any) => t.used)).toEqual(["'Tab1'!A1:A1", undefined]);
    const second = await read(model, { tab: "Bob's" });
    expect(values(second)).toEqual(["/v4/spreadsheets/wb-q/values/'Bob''s'!A1:Z1000"]);
    expect(body(second.res).content).toEqual([["two"]]);
  });

  it("a tab 30 columns wide and 1,100 rows long comes back whole: origin/main's cells are its top-left block, and every other cell follows", async () => {
    const { res } = await read(WIDE);
    const now = body(res);
    const main = mainDrive(WIDE).data.content;
    expect(now.content).toHaveLength(1100);
    expect(now.content.every((r: string[]) => r.length === 30)).toBe(true);
    // origin/main's content is the top-left block, cell for cell.
    expect(now.content.slice(0, main.length).map((r: string[], i: number) => r.slice(0, main[i].length))).toEqual(main);
    expect(now.content[1099][29]).toBe("AD1100");
    // The keys origin/main had keep their names, types, and order.
    const before = JSON.parse(mainDrive(WIDE).text);
    expect(Object.keys(now)).toEqual(Object.keys(before));
    expectNoOtherKeys(now, before, ADDED_DRIVE_KEYS);
    expect(now.coverage).toEqual({
      complete: false,
      tabs: { total: 2, returned: 1, not_returned: ["Tab1"] },
      tab_list: [
        { title: "Wide", hidden: false, rows: 1200, columns: 30, used: "Wide!A1:AD1100" },
        { title: "Tab1", hidden: false, rows: 1000, columns: 26 },
      ],
      // origin/main's echo of its own read; what the extra read added is in
      // also_returned, and whole_tab says every cell is here.
      grid: { columns: 30, rows: 1200, returned: "Wide!A1:Z1000" },
      also_returned: "Wide!A1:AD1100",
      whole_tab: true,
      truncated: false,
    });
  });

  it("a one-tab workbook read whole keeps origin/main's complete (false, its grid passes A1:Z1000) and says whole_tab", async () => {
    const one: ModelSheet = { spreadsheetId: "wb-one", title: "one", tabs: [WIDE.tabs[0]] };
    const now = body((await read(one)).res);
    expect(now.coverage.complete).toBe(false);
    expect(now.coverage.whole_tab).toBe(true);
    expect(now.coverage.next).toBeUndefined();
  });
});

/* ---------- the budget and the cap ---------- */

/** A tab of `columns` columns and `rows` rows whose cells hold `width`
 * characters, each unique (its address, padded with x). */
const sized = (id: string, rows: number, columns: number, width: number, extraTabs: ModelSheet["tabs"] = []): ModelSheet => ({
  spreadsheetId: id,
  title: id,
  tabs: [
    filledTab("Big", 0, { rows, columns }, (r, c) => `${columnLetters(c + 1)}${r + 1}`.padEnd(width, "x")),
    ...extraTabs,
  ],
});

/** Every page the old-way call and its continuations return, by following
 * next until there is none. */
async function follow(model: ModelSheet) {
  const pages: Array<Record<string, any>> = [];
  let args: Record<string, unknown> = {};
  for (let i = 0; i < 50; i++) {
    const { res } = await read(model, args);
    expect(res.isError, res.content[0].text.slice(0, 300)).toBeFalsy();
    const page = body(res);
    pages.push(page);
    const next = page.coverage.next;
    if (!next) return pages;
    expect(next).not.toEqual(args);
    args = next;
  }
  throw new Error("next never ended");
}

/** The tab's rows as a full read has them: every cell, squared up. */
const fullRows = (model: ModelSheet) => {
  const cells = model.tabs[0].cells;
  const width = cells.reduce((m, r) => Math.max(m, r.length), 0);
  return cells.map((r) => [...r, ...Array(width - r.length).fill("")]);
};

describe("a workbook past the budget", () => {
  it("called the old way: all of origin/main's cells in the first answer, the new content held to 100,000 characters, and next continues with no row repeated between continuations", async () => {
    // 55 columns by 500 rows: the 29 columns past Z are about 130,000
    // characters, past the budget.
    const model = sized("wb-budget", 500, 55, 6);
    const pages = await follow(model);
    const [first, ...rest] = pages;
    const main = mainDrive(model).data.content;

    // Every cell origin/main returned is in the first answer, at its place.
    expect(first.content).toHaveLength(main.length);
    expect(first.content.map((r: string[], i: number) => r.slice(0, main[i].length))).toEqual(main);
    // What was added is within the budget.
    const added = JSON.stringify(first.content).length - JSON.stringify(main).length;
    expect(added).toBeGreaterThan(0);
    expect(added).toBeLessThanOrEqual(ANSWER_BUDGET);
    // Rows in full, then rows in their old form, named.
    const { narrow } = first.coverage.rows;
    expect(first.content[narrow.start_row - 2]).toHaveLength(55);
    expect(first.content[narrow.start_row - 1]).toEqual(main[narrow.start_row - 1]);
    expect(narrow.end_row).toBe(500);
    expect(first.coverage.next).toEqual({ tab: "Big", start_row: narrow.start_row });
    expect(first.coverage.truncated).toBe(false);
    expect(first.coverage.complete).toBe(false);

    // The continuations: whole rows, each page within the budget, and the
    // full rows of every answer joined are the tab, with no gap and no row
    // twice.
    for (const page of rest) {
      expect(JSON.stringify(page.content).length).toBeLessThanOrEqual(ANSWER_BUDGET);
      expect(page.coverage.truncated).toBe(false);
    }
    const joined = [...first.content.slice(0, narrow.start_row - 1), ...rest.flatMap((p) => p.content)];
    expect(joined).toEqual(fullRows(model));
    const starts = rest.map((p) => p.coverage.rows.start_row);
    const ends = rest.map((p) => p.coverage.rows.end_row);
    expect(starts[0]).toBe(narrow.start_row);
    for (let i = 1; i < rest.length; i++) expect(starts[i]).toBe(ends[i - 1] + 1);
    expect(rest[rest.length - 1].coverage.complete).toBe(false); // a range from past row 1
    expect(rest[rest.length - 1].coverage.rows.end_row).toBe(500);
  });

  it("rows past 1000 in a tab within Z come after origin/main's thousand rows, up to the budget", async () => {
    const model = sized("wb-long", 9000, 4, 3);
    const pages = await follow(model);
    const main = mainDrive(model).data.content;
    expect(main).toHaveLength(1000);
    expect(pages[0].content.slice(0, 1000)).toEqual(main);
    expect(JSON.stringify(pages[0].content).length - JSON.stringify(main).length).toBeLessThanOrEqual(ANSWER_BUDGET);
    expect(pages[0].coverage.rows.narrow).toBeUndefined();
    expect(pages.flatMap((p) => p.content)).toEqual(fullRows(model));
  });
});

describe("a workbook at the 900 KB cap", () => {
  /** A tab whose origin/main answer's data lands `under` characters below
   * the cap, with `extra` columns past Z, so the new content cannot fit. */
  function nearCap(under: number, extra: number) {
    let width = 30;
    let model = sized("wb-cap", 1000, 26 + extra, width);
    // Each cell is one character wider per step: find the widest that fits,
    // then lengthen the first cell to land exactly.
    while (mainDrive(model).dataLength <= MAX_RESPONSE_SIZE) model = sized("wb-cap", 1000, 26 + extra, ++width);
    model = sized("wb-cap", 1000, 26 + extra, width - 1);
    const short = MAX_RESPONSE_SIZE - under - mainDrive(model).dataLength;
    model.tabs[0].cells[0][0] += "y".repeat(short);
    expect(mainDrive(model).dataLength).toBe(MAX_RESPONSE_SIZE - under);
    return model;
  }

  it.each([10, 99])("drive_read_file on a tab whose origin/main answer's data was %i characters under the cap returns all of origin/main's cells in its first answer", async (under) => {
    const model = nearCap(under, 4);
    const { res } = await read(model);
    expect(res.content).toHaveLength(1);
    const first = body(res);
    const main = mainDrive(model).data.content;
    expect(first.content).toEqual(main);
    expect(JSON.stringify(dataOf(first)).length).toBeLessThanOrEqual(MAX_RESPONSE_SIZE);
    expect(first.coverage.truncated).toBe(false);
    expect(first.coverage.rows.narrow).toEqual({ start_row: 1, end_row: 1000 });
    expect(first.coverage.next).toEqual({ tab: "Big", start_row: 1 });
  });

  it("a tab whose origin/main answer fitted the cap exactly within Z comes back exactly as before, with nothing held", async () => {
    const model = nearCap(0, 0);
    const first = body((await read(model)).res);
    expect(JSON.stringify(dataOf(first))).toBe(JSON.stringify(mainDrive(model).data));
    expect(first.coverage.next).toBeUndefined();
    expect(first.coverage.complete).toBe(true);
  });

  it("a row whose full form passes the cap on its own is named, and next moves past it", async () => {
    const model = sized("wb-huge", 3, 30, 3);
    model.tabs[0].cells[1][28] = "z".repeat(MAX_RESPONSE_SIZE);
    const pages = await follow(model);
    // The old-way answer holds every cell origin/main returned (row 1 in
    // full, rows 2 and 3 from A to Z); the continuation finds row 2 too large
    // alone, names it, and the next continuation reads row 3.
    const main = mainDrive(model).data.content;
    expect(pages[0].content.map((r: string[], i: number) => r.slice(0, main[i].length))).toEqual(main);
    expect(pages[0].coverage.rows.narrow).toEqual({ start_row: 2, end_row: 3 });
    const named = pages.find((p) => p.coverage.full_form_too_large);
    expect(named?.coverage.full_form_too_large).toEqual({ start_row: 2 });
    expect(named?.coverage.next.start_row).toBe(3);
    for (const p of pages) expect(JSON.stringify(dataOf(p)).length).toBeLessThanOrEqual(MAX_RESPONSE_SIZE);
  });
});

/* ---------- tab, start_row, max_rows ---------- */

describe("drive_read_file reads another tab and a range of rows", () => {
  it("tab names a hidden tab, by its title in any case", async () => {
    const now = body((await read(NARROW, { tab: "hidden CALC" })).res);
    expect(now.content).toEqual([["secret", "1"]]);
    expect(now.coverage.tabs).toEqual({ total: 4, returned: 1, not_returned: ["Summary", "Q1 data", "Chart1"] });
    expect(now.coverage.grid).toEqual({ columns: 5, rows: 100, returned: "'Hidden calc'!A1:E100" });
    expect(now.coverage.rows).toEqual({ total: 1, start_row: 1, end_row: 1, range: "'Hidden calc'!A1:B1" });
  });

  it("start_row and max_rows read whole rows, and next carries max_rows on", async () => {
    const now = body((await read(NARROW, { tab: "Summary", start_row: 2, max_rows: 2 })).res);
    expect(now.content).toEqual([
      ["Pens", "3", "4", "7"],
      ["Paper", "10", "", "10"],
    ]);
    // The read stopped short of the grid's end, so the rows holding data
    // are not counted.
    expect(now.coverage.rows).toEqual({ start_row: 2, end_row: 3, range: "Summary!A2:D3" });
    expect(now.coverage.next).toEqual({ tab: "Summary", start_row: 4, max_rows: 2 });
    expect(now.coverage.complete).toBe(false);
    const last = body((await read(NARROW, now.coverage.next)).res);
    expect(last.content).toEqual([
      ["", "", "", ""],
      ["Merged heading", "", "", "note"],
    ]);
  });

  it("a tab past the budget: whole rows to 100,000 characters, and next continues with no gap and no repeat", async () => {
    const model = sized("wb-tab", 2000, 10, 8);
    const pages: Array<Record<string, any>> = [];
    let args: Record<string, unknown> = { tab: "Big" };
    while (args) {
      const page = body((await read(model, args)).res);
      pages.push(page);
      expect(JSON.stringify(page.content).length).toBeLessThanOrEqual(ANSWER_BUDGET);
      if (!page.coverage.next) break;
      expect(page.coverage.next).not.toEqual(args);
      args = page.coverage.next;
    }
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.flatMap((p) => p.content)).toEqual(fullRows(model));
  });

  it.each([
    [{ tab: "Nope" }, /drive_read_file: the spreadsheet has no tab "Nope"\. Its tabs: "Summary", "Q1 data", "Hidden calc", "Chart1"\./],
    [{ tab: "Chart1" }, /drive_read_file: the tab "Chart1" is a chart sheet, with no cells to read\./],
    [{ tab: "all" }, /drive_read_file: tab "all" reads every tab of a Google Doc; a workbook is read one tab at a time/],
    [{ start_row: 0 }, /drive_read_file: start_row is a row number, 1 or more\./],
    [{ max_rows: 1.5 }, /drive_read_file: max_rows is a number of rows, 1 or more\./],
    [{ start_row: 1001 }, /drive_read_file: start_row is 1001, and the tab "Summary" has 1000 rows\./],
  ])("%j is refused, naming what to send", async (args, words) => {
    const { res } = await read(NARROW, args);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(words);
  });

  it("start_row and max_rows are refused for a file that is not a workbook, and start_index for a workbook", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ name: "d", mimeType: "application/vnd.google-apps.document" })));
    const doc = await call("drive_read_file", { file_id: "d", start_row: 2 });
    expect(doc.content[0].text).toMatch(/start_row and max_rows apply to a Google Sheets or Excel file; "d" is application\/vnd\.google-apps\.document\./);
    vi.restoreAllMocks();
    const { res } = await read(NARROW, { start_index: 3 });
    expect(res.content[0].text).toMatch(/tab and start_index apply to a Google Doc or Word file, and tab also to a Google Sheets or Excel file; "Budget été" is application\/vnd\.google-apps\.spreadsheet\./);
  });
});

/* ---------- failures keep the old answer ---------- */

describe("when the fuller read cannot be made", () => {
  const refuse = (match: (req: Sent) => boolean) => (req: Sent) =>
    match(req) ? new Response(JSON.stringify({ error: { code: 400, message: "boom", status: "INVALID_ARGUMENT" } }), { status: 400 }) : undefined;

  it("a failure of origin/main's own values read fails the call, as it did on origin/main", async () => {
    serveWorkbook(NARROW, GOOGLE_SHEET, refuse((r) => decodeURIComponent(r.url.pathname).endsWith("/values/A1:Z1000")));
    const res = await call("drive_read_file", { file_id: "wb-narrow" });
    expect(res.isError).toBe(true);
  });

  it("a start_row inside the grid but past the data answers no rows and no next", async () => {
    const now = body((await read(NARROW, { tab: "Summary", start_row: 7 })).res);
    expect(now.content).toEqual([]);
    expect(now.coverage.next).toBeUndefined();
    // A read from past row 1 that found nothing does not know where the data
    // before it ends, so it names no total.
    expect(now.coverage.rows).toEqual({ start_row: 7, end_row: 6 });
  });

  it("a failed tab-properties call on a call made the old way answers as origin/main did: the values, and the tab list not counted", async () => {
    serveWorkbook(NARROW, GOOGLE_SHEET, refuse((r) => r.url.hostname === "sheets.googleapis.com" && r.url.searchParams.has("fields")));
    const now = body(await call("drive_read_file", { file_id: "wb-narrow" }));
    expect(now.content).toEqual(JSON.parse(MAIN.narrow_drive).content);
    expect(now.coverage.complete).toBe(false);
    expect(now.coverage.unavailable).toMatch(/^The tab list could not be read/);
  });

  it("a call with tab is the caller's new read: a failure is the answer", async () => {
    serveWorkbook(NARROW, GOOGLE_SHEET, refuse((r) => r.url.pathname.includes("/values/")));
    const res = await call("drive_read_file", { file_id: "wb-narrow", tab: "Summary" });
    expect(res.isError).toBe(true);
  });

});

/* ---------- sheets_get_metadata ---------- */

describe("sheets_get_metadata with include_used gains each tab's used range", () => {
  const meta = (id: string, extra: Record<string, unknown> = {}) => call("sheets_get_metadata", { spreadsheet_id: id, include_used: true, ...extra });
  it("origin/main's answer plus only used, byte for byte, read with one values.batchGet", async () => {
    const sent = serveWorkbook(NARROW);
    const res = await meta("wb-narrow");
    const now = body(res);
    const before = JSON.parse(MAIN.narrow_meta);
    // Pretty, as origin/main wrote it.
    expect(JSON.stringify(withoutKeys(now, ADDED_META_KEYS), null, 2)).toBe(MAIN.narrow_meta);
    expectNoOtherKeys(now, before, ADDED_META_KEYS);
    expect(now.tabs.map((t: any) => t.used)).toEqual(["Summary!A1:D6", "'Q1 data'!A1:B2", "'Hidden calc'!A1:B1", undefined]);
    const sheets = sent.filter((s) => s.url.hostname === "sheets.googleapis.com");
    expect(sheets).toHaveLength(2);
    expect(sheets[1].url.searchParams.getAll("ranges")).toEqual(["'Summary'", "'Q1 data'", "'Hidden calc'"]);
    // No cell value is in the answer.
    expect(res.content[0].text).not.toContain("Pens");
  });

  it("a tab with no data says used null", async () => {
    serveWorkbook({ spreadsheetId: "e", title: "e", tabs: [{ title: "Empty", sheetId: 0, rows: 1000, columns: 26, cells: [] }] });
    const now = body(await meta("e"));
    expect(now.tabs[0].used).toBeNull();
  });

  it("when the values read fails, origin/main's answer and a sentence saying why", async () => {
    serveWorkbook(NARROW, GOOGLE_SHEET, (r) =>
      r.url.pathname.endsWith("values:batchGet") ? new Response(JSON.stringify({ error: { code: 400, message: "boom", status: "INVALID_ARGUMENT" } }), { status: 400 }) : undefined
    );
    const now = body(await meta("wb-narrow"));
    expect(JSON.stringify(withoutKeys(now, ["used_unavailable"]), null, 2)).toBe(MAIN.narrow_meta);
    expect(now.used_unavailable).toMatch(/^The used range of 3 of 3 tabs could not be read, so those tabs have no used: /);
  });

  it("the wide workbook: origin/main's answer plus used", async () => {
    serveWorkbook(WIDE);
    const now = body(await meta("wb-wide"));
    expect(JSON.stringify(withoutKeys(now, ADDED_META_KEYS), null, 2)).toBe(MAIN.wide_meta);
    expect(now.tabs.map((t: any) => t.used)).toEqual(["Wide!A1:AD1100", "'Tab1'!A1:A1"]);
  });

  it("a spreadsheet whose origin/main answer was within 400 characters of the cap answers origin/main's answer, with nothing added", async () => {
    // Many small tabs: origin/main's pretty answer near 900,000 characters.
    const tab = (i: number) => ({ title: `T${String(i).padStart(5, "0")}`, sheetId: i, rows: 10, columns: 2, cells: [["v"]] });
    const model = (count: number): ModelSheet => ({ spreadsheetId: "m", title: "m", tabs: Array.from({ length: count }, (_, i) => tab(i)) });
    /** origin/main's answer: today's called without include_used, which the
     * test below holds equal to origin/main's, request and answer. */
    const mainMeta = async (count: number) => {
      serveWorkbook(model(count));
      const text = (await call("sheets_get_metadata", { spreadsheet_id: "m" })).content[0].text;
      vi.restoreAllMocks();
      vi.spyOn(retryClock, "sleep").mockResolvedValue();
      return text;
    };
    // The most tabs whose old answer fits the cap.
    let [lo, hi] = [1000, 6000];
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if ((await mainMeta(mid)).length <= MAX_RESPONSE_SIZE) lo = mid;
      else hi = mid - 1;
    }
    const old = await mainMeta(lo);
    expect(old.length).toBeLessThanOrEqual(MAX_RESPONSE_SIZE);
    expect(old.length).toBeGreaterThan(MAX_RESPONSE_SIZE - 400);
    serveWorkbook(model(lo));
    const res = await meta("m");
    expect(res.content).toHaveLength(1);
    expect(res.content[0].text).toBe(old);
  });

  it("grids past 250,000 cells in all are read in several batchGets, and a failure of one leaves only its tabs without used", async () => {
    const refuse = (r: Sent) =>
      r.url.searchParams.getAll("ranges").includes("'Three'") ? new Response(JSON.stringify({ error: { code: 400, message: "boom", status: "INVALID_ARGUMENT" } }), { status: 400 }) : undefined;
    const big = (title: string, id: number) => ({ title, sheetId: id, rows: 10000, columns: 20, cells: [[title]] });
    const model: ModelSheet = { spreadsheetId: "wb-split", title: "s", tabs: [big("One", 1), big("Two", 2), big("Three", 3)] };
    const sent = serveWorkbook(model, GOOGLE_SHEET, refuse);
    const now = body(await meta("wb-split"));
    const batches = sent.filter((s) => s.url.pathname.endsWith("values:batchGet")).map((s) => s.url.searchParams.getAll("ranges"));
    expect(batches).toEqual([["'One'"], ["'Two'"], ["'Three'"]]);
    expect(now.tabs.map((t: any) => t.used)).toEqual(["One!A1:A1", "Two!A1:A1", undefined]);
    expect(now.used_unavailable).toMatch(/^The used range of 1 of 3 tabs could not be read/);
  });

  it("names past 6,000 characters of query are split over several batchGets, every tab asked for once, in order", async () => {
    const title = (i: number) => `Region ${String(i).padStart(3, "0")} ${"long name ".repeat(5)}`;
    const model: ModelSheet = {
      spreadsheetId: "wb-many",
      title: "many",
      tabs: Array.from({ length: 200 }, (_, i) => ({ title: title(i), sheetId: i, rows: 10, columns: 2, cells: [[`v${i}`]] })),
    };
    const sent = serveWorkbook(model);
    const now = body(await meta("wb-many"));
    const batches = sent.filter((s) => s.url.pathname.endsWith("values:batchGet"));
    expect(batches.length).toBeGreaterThan(1);
    for (const b of batches) expect(b.url.search.length).toBeLessThanOrEqual(6_100);
    expect(batches.flatMap((b) => b.url.searchParams.getAll("ranges"))).toEqual(model.tabs.map((t) => `'${t.title}'`));
    expect(now.tabs.every((t: any) => typeof t.used === "string")).toBe(true);
  });
});

/* ---------- only what is asked for is read (HQ, PR 301) ---------- */

/** The Sheets requests a call made, as method, path, and query. */
const sheetsRequests = (sent: Sent[]) =>
  sent
    .filter((s) => s.url.hostname === "sheets.googleapis.com")
    .map((s) => `${s.method} ${decodeURIComponent(s.url.pathname)}${s.url.search ? ` ${decodeURIComponent(s.url.search)}` : ""}`);

describe("a read reads only what it returns", () => {
  it("sheets_get_metadata called the old way makes exactly origin/main's one request and answers origin/main's answer, byte for byte", async () => {
    const sent = serveWorkbook(NARROW);
    const res = await call("sheets_get_metadata", { spreadsheet_id: "wb-narrow" });
    expect(res.content).toHaveLength(1);
    expect(res.content[0].text).toBe(MAIN.narrow_meta);
    expect(sheetsRequests(sent)).toEqual([
      "GET /v4/spreadsheets/wb-narrow ?fields=spreadsheetId,spreadsheetUrl,properties(title,locale,timeZone),sheets.properties(sheetId,title,index,sheetType,hidden,gridProperties(rowCount,columnCount,frozenRowCount,frozenColumnCount))",
    ]);
    vi.restoreAllMocks();
    serveWorkbook(WIDE);
    expect((await call("sheets_get_metadata", { spreadsheet_id: "wb-wide" })).content[0].text).toBe(MAIN.wide_meta);
  });

  it("sheets_get_metadata with include_used reads the grid tabs' values in one values.batchGet and adds used", async () => {
    const sent = serveWorkbook(NARROW);
    const now = body(await call("sheets_get_metadata", { spreadsheet_id: "wb-narrow", include_used: true }));
    expect(JSON.stringify(withoutKeys(now, ADDED_META_KEYS), null, 2)).toBe(MAIN.narrow_meta);
    expect(now.tabs.map((t: any) => t.used)).toEqual(["Summary!A1:D6", "'Q1 data'!A1:B2", "'Hidden calc'!A1:B1", undefined]);
    const batches = sent.filter((s) => s.url.pathname.endsWith("values:batchGet"));
    expect(batches.map((b) => b.url.searchParams.getAll("ranges"))).toEqual([["'Summary'", "'Q1 data'", "'Hidden calc'"]]);
  });

  it("drive_read_file, a default read of a grid inside A1:Z1000: origin/main's two requests and nothing else", async () => {
    const { sent } = await read(NARROW);
    expect(sheetsRequests(sent)).toEqual([
      "GET /v4/spreadsheets/wb-narrow/values/A1:Z1000",
      "GET /v4/spreadsheets/wb-narrow ?fields=sheets.properties(title,hidden,gridProperties)",
    ]);
  });

  it.each([
    ["a read of a named tab", { tab: "Hidden calc" }, "'Hidden calc'!A1:E100"],
    ["a read from a row", { tab: "Q1 data", start_row: 2 }, "'Q1 data'!A2:Z1000"],
  ])("drive_read_file, %s: the tab properties and one bounded range of that tab, and no values request for any other tab", async (_label, args, range) => {
    const { sent } = await read(NARROW, args);
    expect(sheetsRequests(sent)).toEqual([
      "GET /v4/spreadsheets/wb-narrow ?fields=sheets.properties(title,hidden,gridProperties)",
      `GET /v4/spreadsheets/wb-narrow/values/${range}`,
    ]);
  });

  it("drive_read_file's tab_list gives every tab its hidden flag and grid, and used only for the tab read", async () => {
    const now = body((await read(NARROW, { tab: "Q1 data" })).res);
    expect(now.coverage.tab_list).toEqual([
      { title: "Summary", hidden: false, rows: 1000, columns: 26 },
      { title: "Q1 data", hidden: false, rows: 1000, columns: 26, used: "'Q1 data'!A1:B2" },
      { title: "Hidden calc", hidden: true, rows: 100, columns: 5 },
      { title: "Chart1", hidden: false },
    ]);
  });
});

/* ---------- origin/main's requests and speed (HQ, PR 301, second read) ---------- */

/** The tab HQ's reviewer named: 60 columns by 3,000 rows. */
const DATA: ModelSheet = {
  spreadsheetId: "wb-data",
  title: "Data",
  tabs: [filledTab("Data", 0, { rows: 3000, columns: 60 }, (r, c) => `${columnLetters(c + 1)}${r + 1}`)],
};
const refusal = (status: number) => new Response(JSON.stringify({ error: { code: status, message: "no", status: "X" } }), { status });
/** The fuller read: a values request that is not origin/main's A1:Z1000. */
const isFullerRead = (r: Sent) => r.url.pathname.includes("/values/") && !decodeURIComponent(r.url.pathname).endsWith("/values/A1:Z1000");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe("a call made the old way keeps origin/main's requests and speed", () => {
  it("sends origin/main's two requests first, together: the values of A1:Z1000 and the tab properties", async () => {
    let inFlight = 0;
    let most = 0;
    const sent = serveWorkbook(WIDE, GOOGLE_SHEET, async (req) => {
      if (req.url.hostname !== "sheets.googleapis.com") return undefined;
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      return undefined;
    });
    await call("drive_read_file", { file_id: "wb-wide" });
    const requests = sheetsRequests(sent);
    expect(requests.slice(0, 2)).toEqual([
      "GET /v4/spreadsheets/wb-wide/values/A1:Z1000",
      "GET /v4/spreadsheets/wb-wide ?fields=sheets.properties(title,hidden,gridProperties)",
    ]);
    expect(most).toBe(2);
  });

  it("reads the rest of the tab in one range bounded in rows and columns, sized to the budget, never the whole tab", async () => {
    const { res, sent } = await read(DATA);
    const rows = Math.floor(reader.FULLER_READ_CELLS / 60);
    expect(sheetsRequests(sent)).toEqual([
      "GET /v4/spreadsheets/wb-data/values/A1:Z1000",
      "GET /v4/spreadsheets/wb-data ?fields=sheets.properties(title,hidden,gridProperties)",
      `GET /v4/spreadsheets/wb-data/values/'Data'!A1:BH${rows}`,
    ]);
    const now = body(res);
    const { narrow } = now.coverage.rows;
    const k = narrow.start_row - 1;
    expect(k).toBeGreaterThan(0);
    // grid.returned keeps origin/main's meaning, what content holds: the
    // answer is not one rectangle, so it is origin/main's A1:Z1000 echo,
    // wholly present, and the rows given past Z are named apart.
    expect(now.coverage.grid).toEqual({ columns: 60, rows: 3000, returned: "Data!A1:Z1000" });
    expect(now.coverage.also_returned).toBe(`Data!A1:BH${k}`);
    expect(now.content).toHaveLength(1000);
    expect(now.content[k - 1]).toHaveLength(60);
    expect(now.content[k]).toHaveLength(26);
    expect(now.coverage.next).toEqual({ tab: "Data", start_row: k + 1 });
    expect(now.coverage.complete).toBe(false);
  });

  it("a tab whose grid is within A1:Z1000 needs nothing past origin/main's two requests", async () => {
    const { sent } = await read(NARROW);
    expect(sheetsRequests(sent)).toHaveLength(2);
  });

  it("a fuller read slower than its own timeout is dropped: origin/main's answer, and coverage says why", async () => {
    const before = reader.fullerRead.timeoutMs;
    reader.fullerRead.timeoutMs = 50;
    try {
      serveWorkbook(WIDE, GOOGLE_SHEET, (req, signal) =>
        isFullerRead(req) ? new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason))) : undefined
      );
      const started = Date.now();
      const now = body(await call("drive_read_file", { file_id: "wb-wide" }));
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(sha(JSON.stringify(withoutKeys(now, ADDED_DRIVE_KEYS)))).toBe(MAIN.wide_drive.sha256);
      expect(now.coverage.rest_unread).toMatch(/^The rest of the tab was not read: .*timed out/);
      expect(now.coverage.next).toEqual({ tab: "Wide", start_row: 1 });
      expect(now.coverage.tab_list[0]).toEqual({ title: "Wide", hidden: false, rows: 1200, columns: 30 });
    } finally {
      reader.fullerRead.timeoutMs = before;
    }
  });

  it("a fuller read past the transport's 10 MB limit is dropped the same way", async () => {
    serveWorkbook(WIDE, GOOGLE_SHEET, (req) => (isFullerRead(req) ? new Response("x".repeat(10 * 1024 * 1024 + 10)) : undefined));
    const now = body(await call("drive_read_file", { file_id: "wb-wide" }));
    expect(sha(JSON.stringify(withoutKeys(now, ADDED_DRIVE_KEYS)))).toBe(MAIN.wide_drive.sha256);
    expect(now.coverage.rest_unread).toMatch(/^The rest of the tab was not read: .*larger than/);
  });

  it("a rate-limited fuller read is not retried", async () => {
    const sent = serveWorkbook(WIDE, GOOGLE_SHEET, (req) => (isFullerRead(req) ? refusal(429) : undefined));
    const now = body(await call("drive_read_file", { file_id: "wb-wide" }));
    expect(sent.filter(isFullerRead)).toHaveLength(1);
    expect(now.coverage.rest_unread).toMatch(/^The rest of the tab was not read: /);
  });

  it("an Excel file whose fuller read fails still has its temporary copy deleted", async () => {
    const sent = serveWorkbook({ ...WIDE, spreadsheetId: "tmp-copy" }, XLSX, (req) => (isFullerRead(req) ? refusal(500) : undefined));
    const now = body(await call("drive_read_file", { file_id: "wb-wide-xlsx" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(now.coverage.rest_unread).toMatch(/^The rest of the tab was not read: /);
    expect(sent.some((s) => s.method === "DELETE" && decodeURIComponent(s.url.pathname).endsWith("/files/tmp-copy"))).toBe(true);
  });

  it("an A1:Z1000 block past the cap answers origin/main's two parts, byte for byte, and next reaches the columns past Z", async () => {
    const { res } = await read(OVER);
    expect(res.content).toHaveLength(MAIN.over_drive.parts);
    expect(res.content[0].text.length).toBe(MAIN.over_drive.first.length);
    expect(sha(res.content[0].text)).toBe(MAIN.over_drive.first.sha256);
    const second = JSON.parse(res.content[1].text);
    expect(JSON.stringify(withoutKeys(second, ADDED_DRIVE_KEYS))).toBe(MAIN.over_drive.second);
    expect(second.coverage.next).toEqual({ tab: "Over", start_row: 1 });
    const page = body((await read(OVER, second.coverage.next)).res);
    expect(page.content[0]).toHaveLength(30);
    expect(page.content[0][29]).toBe("AD1".padEnd(40, "x"));
  });
});

describe("a call with tab, start_row, or max_rows reads a bounded range too", () => {
  it("a large-grid tab paged with start_row makes only bounded reads, and the pages joined are the rows", async () => {
    const rows = Math.floor(Math.ceil(ANSWER_BUDGET / 3) / 60);
    const pages: Array<Record<string, any>> = [];
    const reads: string[] = [];
    let args: Record<string, unknown> = { tab: "Data" };
    for (let i = 0; i < 60; i++) {
      const { res, sent } = await read(DATA, args);
      reads.push(...sent.filter((s) => s.url.pathname.includes("/values/")).map((s) => decodeURIComponent(s.url.pathname).split("/values/")[1]));
      const page = body(res);
      pages.push(page);
      expect(JSON.stringify(page.content).length).toBeLessThanOrEqual(ANSWER_BUDGET);
      if (!page.coverage.next) break;
      args = page.coverage.next;
    }
    expect(pages.length).toBeGreaterThan(5);
    expect(pages.flatMap((p) => p.content)).toEqual(fullRows(DATA));
    // One read a page, each bounded: columns A to the grid's last, rows from
    // start_row, the budget's rows and as many again to see what follows,
    // never past the grid.
    expect(reads).toHaveLength(pages.length);
    for (const [i, r] of reads.entries()) {
      const m = /^'Data'!A(\d+):BH(\d+)$/.exec(r);
      expect(m, r).not.toBeNull();
      const [from, to] = [Number(m![1]), Number(m![2])];
      expect(from).toBe(pages[i].coverage.rows.start_row);
      expect(to).toBe(Math.min(3000, from + 2 * rows - 1));
    }
    expect(pages[pages.length - 1].coverage.rows.total).toBe(3000);
  });

  it("max_rows smaller than the budget bounds the read the same way", async () => {
    const { sent, res } = await read(DATA, { tab: "Data", start_row: 11, max_rows: 5 });
    expect(sent.filter((s) => s.url.pathname.includes("/values/")).map((s) => decodeURIComponent(s.url.pathname).split("/values/")[1])).toEqual(["'Data'!A11:BH115"]);
    const now = body(res);
    expect(now.content).toHaveLength(5);
    expect(now.coverage.next).toEqual({ tab: "Data", start_row: 16, max_rows: 5 });
    expect(now.coverage.grid.returned).toBe("Data!A11:BH15");
  });

  it("a blank row inside the data does not end the pages", async () => {
    const now = body((await read(NARROW, { tab: "Summary", start_row: 3, max_rows: 1 })).res);
    expect(now.content).toEqual([["Paper", "10", "", "10"]]);
    expect(now.coverage.next).toEqual({ tab: "Summary", start_row: 4, max_rows: 1 });
    const blank = body((await read(NARROW, now.coverage.next)).res);
    expect(blank.content).toEqual([[]]);
    expect(blank.coverage.next).toEqual({ tab: "Summary", start_row: 5, max_rows: 1 });
  });

  it("a bounded read that fails or times out is the answer: the failure in its own words", async () => {
    const before = reader.fullerRead.timeoutMs;
    reader.fullerRead.timeoutMs = 50;
    try {
      serveWorkbook(DATA, GOOGLE_SHEET, (req, signal) =>
        req.url.pathname.includes("/values/") ? new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason))) : undefined
      );
      const res = await call("drive_read_file", { file_id: "wb-data", tab: "Data", start_row: 100 });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(/timed out/);
    } finally {
      reader.fullerRead.timeoutMs = before;
    }
  });
});

/* ---------- HQ's third read of PR 301 ---------- */

/** A tab whose cells are given by row: each listed row holds `columns`
 * cells, `cell(r, c)`, the rest of the grid empty. */
function sparseTab(title: string, grid: { rows: number; columns: number }, rows: number[], columns: number, cell = (r: number, c: number) => `${columnLetters(c + 1)}${r + 1}`) {
  const cells: string[][] = [];
  for (const r of rows) cells[r] = Array.from({ length: columns }, (_, c) => cell(r, c));
  for (let i = 0; i < cells.length; i++) cells[i] ??= [];
  return { title, sheetId: 0, rows: grid.rows, columns: grid.columns, cells };
}
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from - 1 + i);

/** Every non-empty cell of the model's first tab, by "row,column" (1-based). */
function modelCells(model: ModelSheet): Map<string, string> {
  const out = new Map<string, string>();
  model.tabs[0].cells.forEach((row, r) => row.forEach((v, c) => v && out.set(`${r + 1},${c + 1}`, v)));
  return out;
}
/** Every non-empty cell the pages hold, placed by each page's start row. */
function pageCells(pages: Array<Record<string, any>>): Map<string, string> {
  const out = new Map<string, string>();
  pages.forEach((page, i) => {
    const start = i === 0 ? 1 : page.coverage.rows.start_row;
    (page.content as string[][]).forEach((row, r) =>
      row.forEach((v, c) => {
        if (!v) return;
        const key = `${start + r},${c + 1}`;
        if (out.has(key)) expect(out.get(key), key).toBe(v);
        out.set(key, v);
      })
    );
  });
  return out;
}

describe("an old-style call keeps origin/main's grid.returned and complete", () => {
  it.each([
    ["data only in A1:J50 of a 30 by 1,200 grid", range(1, 50), 10],
    ["data in A:B, rows 1 to 1,100", range(1, 1100), 2],
  ])("%s: grid.returned is origin/main's echo, complete is origin/main's, and what the extra read adds is in new keys", async (_label, rows, columns) => {
    const model: ModelSheet = { spreadsheetId: "wb-t", title: "t", tabs: [sparseTab("T", { rows: 1200, columns: 30 }, rows, columns)] };
    const now = body((await read(model)).res);
    const main = JSON.parse(mainDrive(model).text);
    // Coverage is origin/main's, key for key, once the added keys are removed.
    expect(JSON.stringify(withoutKeys(now, ADDED_DRIVE_KEYS).coverage)).toBe(JSON.stringify(main.coverage));
    expect(now.coverage.grid.returned).toBe("T!A1:Z1000");
    expect(now.coverage.complete).toBe(false);
    expect(now.coverage.whole_tab).toBe(true);
    expect(now.coverage.next).toBeUndefined();
    if (rows.length <= 1000) {
      // Content is origin/main's byte for byte, so nothing is added.
      expect(JSON.stringify(now.content)).toBe(JSON.stringify(main.content));
      expect(now.coverage.also_returned).toBeUndefined();
    } else {
      expect(now.content.slice(0, 1000)).toEqual(main.content);
      expect(now.content).toHaveLength(1100);
      expect(now.coverage.also_returned).toBe("T!A1:AD1100");
    }
  });
});

describe("following next reaches every cell", () => {
  it.each([
    ["200 columns, data in rows 1 to 50 and 901 to 905", { rows: 1000, columns: 200 }, [...range(1, 50), ...range(901, 905)], 200, -1],
    ["30 by 5,000, data to row 1,100 and one cell in row 4,000", { rows: 5000, columns: 30 }, range(1, 1100), 30, 4000],
  ])("%s", async (_label, grid, rows, columns, lone) => {
    const tab = sparseTab("Gaps", grid, rows, columns);
    if (lone > 0) {
      tab.cells[lone - 1] = [];
      tab.cells[lone - 1][28] = "lone";
      for (let i = 0; i < 28; i++) tab.cells[lone - 1][i] = "";
    }
    const model: ModelSheet = { spreadsheetId: "wb-gaps", title: "g", tabs: [tab] };
    const pages = await follow(model);
    // An answer that is not complete always carries a next that moves on.
    for (const p of pages.slice(0, -1)) expect(p.coverage.next).toBeDefined();
    expect(pages[pages.length - 1].coverage.next).toBeUndefined();
    expect(pageCells(pages)).toEqual(modelCells(model));
  });
});

describe("an unexpected answer to the extra read drops it", () => {
  it.each([
    ["a 200 whose values are not rows", () => new Response(JSON.stringify({ range: "Wide!A1:AD1200", values: 5 }))],
    ["a 200 that is not JSON", () => new Response("<html>busy</html>")],
  ])("%s: origin/main's answer, and rest_unread", async (_label, answer) => {
    serveWorkbook(WIDE, GOOGLE_SHEET, (req) => (isFullerRead(req) ? answer() : undefined));
    const res = await call("drive_read_file", { file_id: "wb-wide" });
    expect(res.isError).toBeFalsy();
    const now = body(res);
    expect(sha(JSON.stringify(withoutKeys(now, ADDED_DRIVE_KEYS)))).toBe(MAIN.wide_drive.sha256);
    expect(now.coverage.rest_unread).toMatch(/^The rest of the tab was not read: /);
  });
});

describe("time limits on the opt-in reads", () => {
  it("a ranged read refused for rate is not retried: the refusal is the answer, after one request", async () => {
    const sent = serveWorkbook(DATA, GOOGLE_SHEET, (req) => (req.url.pathname.includes("/values/") ? refusal(429) : undefined));
    const res = await call("drive_read_file", { file_id: "wb-data", tab: "Data" });
    expect(res.isError).toBe(true);
    expect(sent.filter((s) => s.url.pathname.includes("/values/"))).toHaveLength(1);
  });

  it("include_used stops at its overall budget, returns the used ranges it has, and names the tabs it did not read", async () => {
    const before = reader.usedRead.budgetMs;
    reader.usedRead.budgetMs = 200;
    try {
      const big = (title: string, id: number) => ({ title, sheetId: id, rows: 10000, columns: 20, cells: [[title]] });
      const model: ModelSheet = { spreadsheetId: "wb-slow", title: "s", tabs: [big("One", 1), big("Two", 2), big("Three", 3)] };
      serveWorkbook(model, GOOGLE_SHEET, async (req, signal) => {
        if (!req.url.pathname.endsWith("values:batchGet")) return undefined;
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 120);
          signal?.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason)));
        });
        return undefined;
      });
      const started = Date.now();
      const now = body(await call("sheets_get_metadata", { spreadsheet_id: "wb-slow", include_used: true }));
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(now.tabs.map((t: any) => t.used)).toEqual(["One!A1:A1", undefined, undefined]);
      expect(now.used_not_read).toEqual(["Two", "Three"]);
    } finally {
      reader.usedRead.budgetMs = before;
    }
  });

  const threeBig: ModelSheet = {
    spreadsheetId: "wb-slow",
    title: "s",
    tabs: ["One", "Two", "Three"].map((title, i) => ({ title, sheetId: i + 1, rows: 10000, columns: 20, cells: [[title]] })),
  };

  it("a read the budget's timeout cut is a tab not read, even when the clock has not reached the deadline", async () => {
    const before = reader.usedRead.budgetMs;
    reader.usedRead.budgetMs = 20;
    // A timer can fire just before the clock shows its time. Held still, the
    // clock never shows it.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      serveWorkbook(threeBig, GOOGLE_SHEET, async (req, signal) => {
        if (!req.url.pathname.endsWith("values:batchGet")) return undefined;
        return new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
      });
      const now = body(await call("sheets_get_metadata", { spreadsheet_id: "wb-slow", include_used: true }));
      expect(now.used_not_read).toEqual(["One", "Two", "Three"]);
      expect(now).not.toHaveProperty("used_unavailable");
    } finally {
      clock.mockRestore();
      reader.usedRead.budgetMs = before;
    }
  });

  it("a timeout with budget to spare is still a failed read", async () => {
    serveWorkbook(threeBig, GOOGLE_SHEET, async (req) => {
      if (!req.url.pathname.endsWith("values:batchGet")) return undefined;
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    const now = body(await call("sheets_get_metadata", { spreadsheet_id: "wb-slow", include_used: true }));
    expect(now).not.toHaveProperty("used_not_read");
    expect(now.used_unavailable).toContain("timed out");
  });
});

/* ---------- HQ's fourth read of PR 301 ---------- */

/** Every page from a call with tab, following next to the end. */
async function walkTab(model: ModelSheet, tab: string) {
  const pages: Array<Record<string, any>> = [];
  let args: Record<string, unknown> = { tab };
  for (let i = 0; i < 400; i++) {
    const page = body((await read(model, args)).res);
    pages.push(page);
    if (!page.coverage.next) return pages;
    expect(page.coverage.next).not.toEqual(args);
    args = page.coverage.next;
  }
  throw new Error("next never ended");
}

describe("rows.total is the last row holding data, or absent", () => {
  it.each([
    ["a wholly empty 26 by 384,615 grid", { rows: 384_615, columns: 26 }, [] as number[], 0],
    ["an empty 10,000 by 1,000 grid", { rows: 1_000, columns: 10_000 }, [] as number[], 0],
    ["data in rows 1 to 50, then a blank tail to row 20,000", { rows: 20_000, columns: 26 }, range(1, 50), 50],
  ])("%s: no page names any other total", async (_label, grid, rows, last) => {
    const model: ModelSheet = { spreadsheetId: "wb-tail", title: "t", tabs: [sparseTab("Tail", grid, rows, Math.min(grid.columns, 4))] };
    const pages = await walkTab(model, "Tail");
    for (const p of pages) if (p.coverage.rows.total !== undefined) expect(p.coverage.rows.total).toBe(last);
    // A blank window says where to learn where the data ends.
    expect(pages.some((p) => p.coverage.rows.blank)).toBe(true);
    for (const p of pages.filter((p) => p.coverage.rows.blank)) expect(p.coverage.data_end).toMatch(/sheets_get_metadata with include_used/);
  });

  it("a one-read tab with no data says total 0", async () => {
    const model: ModelSheet = { spreadsheetId: "wb-e", title: "e", tabs: [{ title: "E", sheetId: 0, rows: 100, columns: 5, cells: [] }] };
    const now = body((await read(model, { tab: "E" })).res);
    expect(now.coverage.rows.total).toBe(0);
  });
});

describe("include_used's budget is hard", () => {
  it("a batch refused for rate is sent once, and the reads together stay inside the budget", async () => {
    const before = reader.usedRead.budgetMs;
    reader.usedRead.budgetMs = 200;
    try {
      const big = (title: string, id: number) => ({ title, sheetId: id, rows: 10000, columns: 20, cells: [[title]] });
      const model: ModelSheet = { spreadsheetId: "wb-429", title: "s", tabs: [big("One", 1), big("Two", 2)] };
      const sent = serveWorkbook(model, GOOGLE_SHEET, async (req) => {
        if (!req.url.pathname.endsWith("values:batchGet")) return undefined;
        await new Promise((r) => setTimeout(r, 80));
        return req.url.searchParams.getAll("ranges").includes("'One'") ? refusal(429) : undefined;
      });
      const started = Date.now();
      const now = body(await call("sheets_get_metadata", { spreadsheet_id: "wb-429", include_used: true }));
      expect(Date.now() - started).toBeLessThan(200 + 60);
      expect(sent.filter((s) => s.url.searchParams.getAll("ranges").includes("'One'"))).toHaveLength(1);
      expect(now.tabs.map((t: any) => t.used)).toEqual([undefined, "Two!A1:A1"]);
      expect(now.used_unavailable).toMatch(/^The used range of 1 of 2 tabs could not be read/);
    } finally {
      reader.usedRead.budgetMs = before;
    }
  });
});

/* ---------- sheets_read is unchanged ---------- */

describe("sheets_read is unchanged", () => {
  it("answers origin/main's answer byte for byte, for one range and for several", async () => {
    serveWorkbook(NARROW);
    expect((await call("sheets_read", { spreadsheet_id: "wb-narrow", range: "Summary" })).content[0].text).toBe(MAIN.narrow_read);
    vi.restoreAllMocks();
    serveWorkbook(NARROW);
    const ranges = ["'Q1 data'!A1:B2", "Summary!A1:D3"];
    expect((await call("sheets_read", { spreadsheet_id: "wb-narrow", ranges })).content[0].text).toBe(MAIN.narrow_read_ranges);
  });
});
