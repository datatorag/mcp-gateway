import type { GwsClient } from "../gws-client.js";
import { errorMessage } from "../gws-client.js";
import { unavailable, type CoverageParts, type TabListEntry } from "../tools/coverage.js";
import { ANSWER_BUDGET, MAX_RESPONSE_SIZE } from "../tools/response.js";
import { quoteTabForRange } from "../tools/sheets-grid.js";
import { readSheetValues } from "../tools/sheets.js";

/* The workbook reader (GWS step 2): one reader for a Google Sheet, and for an
 * Excel file through its converted copy, called by drive_read_file. It
 * returns the rows and their coverage from the same pass.
 *
 * ONLY THE TAB RETURNED IS READ (HQ, PR 301): the tab properties
 * (spreadsheets.get with the mask origin/main already sent), then values.get
 * of that one tab, its name quoted ('Tab1', a quote inside a name doubled),
 * because an unquoted Tab1 is read as a cell. No other tab's cells are asked
 * for, so a read costs what the tab costs, whatever else the workbook holds.
 * The values come back trimmed to where the data ends, so the tab's used
 * range (A1 to its last row and column holding data) is known with no extra
 * call.
 *
 * sheets_get_metadata reads used ranges for every grid tab only when asked
 * (include_used), through `usedRanges`: one values.batchGet with every grid
 * tab quoted, split when the grids pass GRID_CELLS_PER_CALL in all (to stay
 * under the transport's 10 MB limit) or the names pass RANGE_QUERY_PER_CALL
 * characters of query (so no URL is too long). A chart sheet has no cells and
 * is not asked for.
 *
 * WHAT A READ RETURNS. `content` is rows of cell values, as it always was,
 * now with every row and column that holds data, squared up to the tab's used
 * width. Coverage keeps origin/main's keys and their meaning (`tabs`, `grid`,
 * whose `returned` is the range read, as Google echoes it) and adds
 * `tab_list` (every tab: title, hidden, grid rows and columns, and used only
 * for the tab read), `rows`
 * (the rows this answer holds, when it holds less than the tab or comes from
 * a range), and `next`.
 *
 * A CALL MADE THE OLD WAY (no tab, start_row, or max_rows) puts old content
 * first. origin/main returned the leftmost visible tab's A1:Z1000; that block,
 * as origin/main wrote it, is always in the first answer, up to the 900KB cap
 * as before. The rest of the tab is new content, held to the answer budget
 * (100,000 characters of the content): rows are given in full, in order,
 * while the added characters fit, and a row inside the old block that did not
 * fit comes in its old form (A to Z only), named in coverage.rows.narrow.
 * next is {tab, start_row} at the first row not given in full; the call it
 * makes returns those rows again in full, so old content first wins over no
 * repeats, as the deck reader rules. A call with tab, start_row, or max_rows
 * returns whole rows in full from start_row while the content stays within
 * the budget, so pages joined by next never repeat a row.
 *
 * `truncated` is true only when old content is left out (the old block itself
 * past the cap). A row whose full form passes the cap on its own is named in
 * full_form_too_large and next moves past it, so no next equals the arguments
 * of the call it answers.
 *
 * WHEN THE FULLER READ FAILS on a call made the old way (the tab properties
 * or the tab's values), the answer is origin/main's:
 * values.get of A1:Z1000 with its coverage. A call with the new arguments
 * gets the failure. */

/** The block origin/main returned: the leftmost visible tab's A1:Z1000. */
const OLD_RANGE = "A1:Z1000";
const OLD_COLUMNS = 26;
const OLD_ROWS = 1000;
/** The tab properties origin/main read, and all the reader needs. */
export const SHEET_TAB_FIELDS = "sheets.properties(title,hidden,gridProperties)";
/** Grid cells per values.batchGet. 275,000 cells were measured in one call;
 * a dense grid of long values can pass the 10 MB transport limit near there. */
export const GRID_CELLS_PER_CALL = 250_000;
/** Characters of `ranges=` query per values.batchGet, so a workbook of many
 * long tab names never asks for a URL Google refuses as too long. */
export const RANGE_QUERY_PER_CALL = 6_000;

export interface SheetTabProperties {
  title?: string;
  hidden?: boolean;
  gridProperties?: { rowCount?: number; columnCount?: number };
}

/** What the caller asked for. `tool` names the tool in a refusal. */
export interface WorkbookReadArgs {
  tool: string;
  tab?: unknown;
  startRow?: unknown;
  maxRows?: unknown;
}

/** A read the caller asked for that the workbook cannot serve. The caller's
 * mistake; typed so an Excel file's conversion does not reword it as a failed
 * conversion. */
export class WorkbookArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkbookArgumentError";
  }
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1;

/** Refusals that need no call. */
export function checkWorkbookArgs(args: WorkbookReadArgs): { tab?: string; startRow?: number; maxRows?: number } {
  const { tool, tab, startRow, maxRows } = args;
  if (tab !== undefined && (typeof tab !== "string" || tab.trim() === "")) {
    throw new WorkbookArgumentError(`${tool}: tab is a tab's title.`);
  }
  if (startRow !== undefined && !isCount(startRow)) throw new WorkbookArgumentError(`${tool}: start_row is a row number, 1 or more.`);
  if (maxRows !== undefined && !isCount(maxRows)) throw new WorkbookArgumentError(`${tool}: max_rows is a number of rows, 1 or more.`);
  return { tab: tab as string | undefined, startRow: startRow as number | undefined, maxRows: maxRows as number | undefined };
}

/* ---------- reading the values ---------- */

interface TabValues {
  /** The range read, as Google echoes it ("Wide!A1:AD1200"). */
  echo: string;
  values: string[][];
}
type TabRead = TabValues | { failed: unknown } | undefined;

const hasGrid = (t: SheetTabProperties) => Boolean(t.gridProperties);
const gridCells = (t: SheetTabProperties) => (t.gridProperties?.rowCount ?? 0) * (t.gridProperties?.columnCount ?? 0);

/** Every grid tab's values, by tab index (undefined for a tab with no grid),
 * in as few values.batchGet calls as the grid sizes allow. A failed call
 * marks its own tabs failed and does not stop the others. */
export async function readTabValues(client: GwsClient, spreadsheetId: unknown, tabs: SheetTabProperties[]): Promise<TabRead[]> {
  const groups: number[][] = [];
  let cells = 0;
  let query = 0;
  tabs.forEach((t, i) => {
    if (!hasGrid(t)) return;
    const size = gridCells(t);
    const chars = "&ranges=".length + encodeURIComponent(quoteTabForRange(t.title ?? "")).length;
    const full = cells + size > GRID_CELLS_PER_CALL || query + chars > RANGE_QUERY_PER_CALL;
    if (groups.length === 0 || (full && groups[groups.length - 1].length > 0)) {
      groups.push([]);
      cells = 0;
      query = 0;
    }
    groups[groups.length - 1].push(i);
    cells += size;
    query += chars;
  });
  const out: TabRead[] = tabs.map(() => undefined);
  for (const group of groups) {
    const ranges = group.map((i) => quoteTabForRange(tabs[i].title ?? ""));
    try {
      const result = await client.api("sheets", "spreadsheets.values", "batchGet", { params: { spreadsheetId, ranges } });
      // The API answers in the order the ranges were asked for.
      const valueRanges = ((result.data as { valueRanges?: Array<{ range?: string; values?: string[][] }> } | undefined)?.valueRanges ?? []);
      group.forEach((i, j) => {
        const vr = valueRanges[j];
        out[i] = vr ? { echo: typeof vr.range === "string" ? vr.range : ranges[j], values: vr.values ?? [] } : { failed: new Error("no value range answered") };
      });
    } catch (err) {
      for (const i of group) out[i] = { failed: err };
    }
  }
  return out;
}

const columnLetters = (n: number): string => {
  let s = "";
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
};
/** The tab as the echoed range names it ("Wide", "'Q1 data'"). */
const tabPrefix = (echo: string) => echo.slice(0, echo.lastIndexOf("!"));
const widthOf = (rows: string[][]) => rows.reduce((m, r) => Math.max(m, r.length), 0);

/** A1 to the last row and column holding data, or null for a tab with none. */
export function usedOf(read: TabValues): string | null {
  const rows = read.values.length;
  const columns = widthOf(read.values);
  if (rows === 0 || columns === 0) return null;
  return `${tabPrefix(read.echo)}!A1:${columnLetters(columns)}${rows}`;
}

/** sheets_get_metadata's used ranges: one per tab (undefined for a tab not
 * read: no grid, or its call failed), and a sentence when a call failed. */
export async function usedRanges(
  client: GwsClient,
  spreadsheetId: unknown,
  tabs: SheetTabProperties[]
): Promise<{ used: Array<string | null | undefined>; failure?: string }> {
  const reads = await readTabValues(client, spreadsheetId, tabs);
  const failed = reads.filter((r): r is { failed: unknown } => Boolean(r && "failed" in r));
  const used = reads.map((r) => (r && "values" in r ? usedOf(r) : undefined));
  if (failed.length === 0) return { used };
  const gridTabs = tabs.filter(hasGrid).length;
  const reason = errorMessage(failed[0].failed).slice(0, 300);
  return { used, failure: `The used range of ${failed.length} of ${gridTabs} tabs could not be read, so those tabs have no used: ${reason}` };
}

/* ---------- origin/main's read, kept for when the fuller read fails ---------- */

/** The sheet's tabs and the read tab's grid against what was read, as
 * origin/main reported them. The tab read is the one the values answer
 * names; a range with no tab name reads the first visible tab. */
export function sheetCoverage(tabs: SheetTabProperties[], readRange: unknown): CoverageParts {
  const named = tabOfRange(readRange);
  let at = named === undefined ? -1 : tabs.findIndex((t) => t.title === named);
  if (at === -1) at = Math.max(0, tabs.findIndex((t) => !t.hidden));
  const read = tabs[at];
  const grid = read?.gridProperties;
  return {
    tabs: tabsCoverage(tabs, at),
    ...(grid
      ? { grid: { columns: grid.columnCount ?? 0, rows: grid.rowCount ?? 0, returned: typeof readRange === "string" && readRange ? readRange : OLD_RANGE } }
      : {}),
  };
}

function tabOfRange(range: unknown): string | undefined {
  if (typeof range !== "string") return undefined;
  const bang = range.lastIndexOf("!");
  if (bang === -1) return undefined;
  const tab = range.slice(0, bang);
  return /^'.*'$/.test(tab) ? tab.slice(1, -1).replace(/''/g, "'") : tab;
}

const tabsCoverage = (tabs: SheetTabProperties[], at: number) => ({
  total: tabs.length,
  returned: tabs[at] ? 1 : 0,
  not_returned: tabs.filter((_, i) => i !== at).map((t) => `${t.title ?? ""}${t.hidden ? " (hidden)" : ""}`),
});

/** origin/main's read: values.get of A1:Z1000, squared up, with the tab
 * properties when they were read. */
async function oldRead(client: GwsClient, spreadsheetId: unknown, tabs: { sheets: SheetTabProperties[] } | { failed: unknown }) {
  const values = await readSheetValues(client, spreadsheetId, OLD_RANGE);
  const coverage: CoverageParts =
    "sheets" in tabs ? sheetCoverage(tabs.sheets, values.range) : { unavailable: unavailable("tab list", tabs.failed) };
  return { content: values.values as unknown[][], coverage };
}

/* ---------- the reader ---------- */

/** The answer a read becomes, built from its rows, so the reader holds the
 * size cap against the real envelope (everything in the answer but the rows),
 * as the document and deck readers do. */
export type WorkbookShape = (content: unknown[][]) => Record<string, unknown>;

export interface WorkbookRead {
  content: unknown[][];
  coverage: CoverageParts;
}

/** The tab a caller named: by exact title, then by title in any case. */
function findTab(tool: string, tabs: SheetTabProperties[], name: string): number {
  const titles = tabs.map((t) => t.title ?? "");
  let at = titles.indexOf(name);
  if (at === -1) {
    const same = titles.flatMap((t, i) => (t.toLowerCase() === name.toLowerCase() ? [i] : []));
    if (same.length === 1) at = same[0];
  }
  if (at === -1 && name === "all") {
    throw new WorkbookArgumentError(
      `${tool}: tab "all" reads every tab of a Google Doc; a workbook is read one tab at a time, and coverage.tab_list names its tabs.`
    );
  }
  if (at === -1) {
    throw new WorkbookArgumentError(`${tool}: the spreadsheet has no tab ${JSON.stringify(name)}. Its tabs: ${titles.map((t) => JSON.stringify(t)).join(", ")}.`);
  }
  if (!hasGrid(tabs[at])) throw new WorkbookArgumentError(`${tool}: the tab ${JSON.stringify(titles[at])} is a chart sheet, with no cells to read.`);
  return at;
}

const pad = (row: string[], width: number) => (row.length < width ? [...row, ...Array<string>(width - row.length).fill("")] : row);
const rowChars = (row: string[]) => JSON.stringify(row).length;
/** Running sums of a list of lengths. */
const sums = (lengths: number[]) => {
  const out = [0];
  for (const n of lengths) out.push(out[out.length - 1] + n);
  return out;
};
/** The characters a content array of `count` rows takes, rows summing to `rows`. */
const arrayChars = (rows: number, count: number) => 2 + rows + Math.max(0, count - 1);

/** origin/main's block, from the full values: A1:Z1000, each row's trailing
 * empty cells and the trailing empty rows left out as values.get leaves them,
 * then squared up as origin/main squared it. */
function oldBlock(values: string[][]): string[][] {
  const rows = values.slice(0, OLD_ROWS).map((r) => {
    const row = r.slice(0, OLD_COLUMNS);
    let end = row.length;
    while (end > 0 && (row[end - 1] ?? "") === "") end--;
    return row.slice(0, end).map((v) => v ?? "");
  });
  while (rows.length > 0 && rows[rows.length - 1].length === 0) rows.pop();
  const width = widthOf(rows);
  return rows.map((r) => pad(r, width));
}

/** Reads one tab of a workbook. Throws WorkbookArgumentError on a tab or a
 * row it cannot serve. */
export async function readWorkbook(client: GwsClient, spreadsheetId: unknown, args: WorkbookReadArgs, shape: WorkbookShape): Promise<WorkbookRead> {
  const { tab, startRow, maxRows } = checkWorkbookArgs(args);
  const oldWay = tab === undefined && startRow === undefined && maxRows === undefined;

  let tabs: SheetTabProperties[];
  try {
    const result = await client.api("sheets", "spreadsheets", "get", { params: { spreadsheetId, fields: SHEET_TAB_FIELDS } });
    tabs = ((result.data as { sheets?: { properties?: SheetTabProperties }[] } | undefined)?.sheets ?? []).map((s) => s.properties ?? {});
  } catch (err) {
    if (oldWay) return oldRead(client, spreadsheetId, { failed: err });
    throw err;
  }

  const at = tab !== undefined ? findTab(args.tool, tabs, tab) : tabs.findIndex((t) => !t.hidden && hasGrid(t));
  if (at === -1) return oldRead(client, spreadsheetId, { sheets: tabs });
  const title = tabs[at].title ?? "";
  // Only the tab returned is read: the other tabs' cells are never asked for.
  let target: TabValues;
  try {
    const range = quoteTabForRange(title);
    const result = await client.api("sheets", "spreadsheets.values", "get", { params: { spreadsheetId, range } });
    const data = (result.data ?? {}) as { range?: unknown; values?: string[][] };
    target = { echo: typeof data.range === "string" ? data.range : range, values: data.values ?? [] };
  } catch (err) {
    if (oldWay) return oldRead(client, spreadsheetId, { sheets: tabs });
    throw err;
  }

  const values = target.values.map((r) => r.map((v) => v ?? ""));
  const total = values.length;
  const width = widthOf(values);
  const full = values.map((r) => pad(r, width));
  const fullLen = full.map(rowChars);
  const F = sums(fullLen);
  const grid = tabs[at].gridProperties ?? {};
  const coverage: CoverageParts = {
    tabs: tabsCoverage(tabs, at),
    tab_list: tabs.map((t, i): TabListEntry => ({
      title: t.title ?? "",
      hidden: t.hidden === true,
      ...(t.gridProperties ? { rows: t.gridProperties.rowCount ?? 0, columns: t.gridProperties.columnCount ?? 0 } : {}),
      // used only where it was read: the tab this answer returns.
      ...(i === at ? { used: usedOf(target) } : {}),
    })),
    grid: { columns: grid.columnCount ?? 0, rows: grid.rowCount ?? 0, returned: target.echo },
  };
  const envelope = JSON.stringify(shape([])).length - 2;
  const fitsCap = (chars: number) => envelope + chars <= MAX_RESPONSE_SIZE;
  const blockOf = (from: number, to: number) => (to >= from && width > 0 ? `${tabPrefix(target.echo)}!A${from}:${columnLetters(width)}${to}` : undefined);
  const rowsCoverage = (from: number, to: number, narrow?: { start_row: number; end_row: number }) => {
    const range = blockOf(from, to);
    return { total, start_row: from, end_row: to, ...(range ? { range } : {}), ...(narrow ? { narrow } : {}) };
  };

  if (oldWay) {
    const old = oldBlock(values);
    const m0 = old.length;
    const O = sums(old.map(rowChars));
    const oldChars = arrayChars(O[m0], m0);
    if (!fitsCap(oldChars)) {
      // The old block itself passes the cap, as it did on origin/main: whole
      // old rows while they fit, and truncated.
      let m = 0;
      while (m < m0 && fitsCap(arrayChars(O[m + 1], m + 1))) m++;
      coverage.rows = rowsCoverage(1, m, m > 0 ? { start_row: 1, end_row: m } : undefined);
      coverage.next = { tab: title, start_row: m + 1 };
      coverage.cut = true;
      return { content: old.slice(0, m), coverage };
    }
    // Rows 1..k in full, k+1..m0 in their old form.
    const charsAt = (k: number) => arrayChars(F[k] + (O[m0] - O[Math.min(k, m0)]), Math.max(k, m0));
    const ok = (k: number) => charsAt(k) - oldChars <= ANSWER_BUDGET && fitsCap(charsAt(k));
    let k = 0;
    while (k < total && ok(k + 1)) k++;
    const content = [...full.slice(0, k), ...old.slice(k, m0)];
    if (k < total) {
      const end = Math.max(k, m0);
      coverage.rows = rowsCoverage(1, end, k < m0 ? { start_row: k + 1, end_row: m0 } : undefined);
      coverage.next = { tab: title, start_row: k + 1 };
    }
    return { content, coverage };
  }

  // A range: whole rows in full from start_row while the content stays
  // within the budget (the first row always, when it fits the cap).
  const s = startRow ?? 1;
  if (s > Math.max(total, 1)) {
    throw new WorkbookArgumentError(`${args.tool}: start_row is ${s}, and the data in the tab ${JSON.stringify(title)} ends at row ${total}.`);
  }
  const last = Math.min(total, s - 1 + (maxRows ?? Infinity));
  const first = s - 1;
  let end = first;
  if (end < last && !fitsCap(arrayChars(fullLen[end], 1))) {
    // This row alone passes the cap: named, and next moves past it.
    coverage.full_form_too_large = { start_row: s };
    end = first;
    const nextRow = s + 1;
    coverage.rows = rowsCoverage(s, s - 1);
    coverage.rangePartial = true;
    if (nextRow <= total) coverage.next = { tab: title, start_row: nextRow, ...(maxRows !== undefined ? { max_rows: maxRows } : {}) };
    return { content: [], coverage };
  }
  while (end < last) {
    const chars = arrayChars(F[end + 1] - F[first], end + 1 - first);
    if (end > first && (chars > ANSWER_BUDGET || !fitsCap(chars))) break;
    end++;
  }
  coverage.rows = rowsCoverage(s, end);
  coverage.rangePartial = s > 1 || end < total;
  if (end < total) coverage.next = { tab: title, start_row: end + 1, ...(maxRows !== undefined ? { max_rows: maxRows } : {}) };
  return { content: full.slice(first, end), coverage };
}
