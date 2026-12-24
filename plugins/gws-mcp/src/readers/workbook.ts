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
 * A CALL MADE THE OLD WAY (no tab, start_row, or max_rows) sends origin/main's
 * two requests first, in parallel exactly as origin/main sent them: values.get
 * of A1:Z1000 and the tab properties (HQ, PR 301). So origin/main's answer is
 * in hand at origin/main's speed before anything else is asked. Then:
 *
 *  - A block past the 900KB cap answers exactly as origin/main did: the JSON
 *    cut at the cap, then coverage in a part of its own, which adds `next`
 *    ({tab, start_row: 1}) so the columns past Z can still be reached.
 *  - A tab whose grid lies within A1:Z1000 is already whole: nothing more is
 *    read.
 *  - Otherwise the rest of the tab is a bounded extra: ONE values.get of
 *    A1 to the grid's last column and as many rows as FULLER_READ_CELLS
 *    allows (the old block's 26,000 cells and as many more as the budget
 *    could carry at three characters a cell), never the whole tab, with its
 *    own timeout (fullerRead.timeoutMs) and no retry on a rate refusal. When
 *    it is slow or fails, it is dropped: the answer is origin/main's, with
 *    `rest_unread` saying why and `next` ({tab, start_row: 1}) for the rest.
 *
 * With the fuller read in hand, old content comes first: origin/main's rows,
 * as origin/main returned them, are all in the answer; rows go in full, in
 * order, while the added characters fit the answer budget (100,000) and the
 * cap; a row of the old block that did not fit stays in its old form (A to Z
 * only), named in coverage.rows.narrow, and next is {tab, start_row} at the
 * first row not given in full. The call it makes returns those rows again in
 * full: old content first wins over no repeats, as the deck reader rules.
 *
 * `grid.returned` keeps origin/main's meaning, the range content holds, as
 * Google's echo spells the tab. When content is one rectangle (every row in
 * full), it is that rectangle (the whole read range when that came back
 * whole). When it is not, it stays origin/main's A1:Z1000 echo, still wholly
 * present, and `also_returned` names the rows given past Z.
 *
 * A CALL WITH tab, start_row, OR max_rows reads only the tab named (or the
 * leftmost visible one): the tab properties, then values.get of that tab, its
 * name quoted ('Tab1', a quote inside a name doubled), because an unquoted
 * Tab1 is read as a cell. It returns whole rows in full from start_row while
 * the content stays within the budget, so pages joined by next never repeat
 * a row; a failure is the answer.
 *
 * No call reads another tab's cells. sheets_get_metadata reads used ranges
 * for every grid tab only when asked (include_used), through `usedRanges`:
 * one values.batchGet with every grid tab quoted, split when the grids pass
 * GRID_CELLS_PER_CALL in all (to stay under the transport's 10 MB limit) or
 * the names pass RANGE_QUERY_PER_CALL characters of query (so no URL is too
 * long). A chart sheet has no cells and is not asked for.
 *
 * Coverage keeps origin/main's keys and their meaning (`tabs`, `grid`) and
 * adds `tab_list` (every tab: title, hidden, grid rows and columns, and used
 * only for the tab read, when its whole grid was read), `rows`, `next`,
 * `also_returned`, and `rest_unread`. `truncated` is true only when old
 * content is left out. A row whose full form passes the cap on its own is
 * named in full_form_too_large and next moves past it, so no next equals the
 * arguments of the call it answers. */

/** The block origin/main returned: the leftmost visible tab's A1:Z1000. */
const OLD_RANGE = "A1:Z1000";
const OLD_COLUMNS = 26;
const OLD_ROWS = 1000;
/** The tab properties origin/main read, and all the reader needs. */
export const SHEET_TAB_FIELDS = "sheets.properties(title,hidden,gridProperties)";
/** Grid cells per values.batchGet. 275,000 cells were measured in one call;
 * a dense grid of long values can pass the 10 MB transport limit near there. */
export const GRID_CELLS_PER_CALL = 250_000;
/** The cells the old-way fuller read may ask for: the old block's 26,000,
 * and as many more as the answer budget could carry at three characters a
 * cell (an empty cell and its comma). The range is the grid's columns by as
 * many rows as that allows. */
export const FULLER_READ_CELLS = OLD_COLUMNS * OLD_ROWS + Math.ceil(ANSWER_BUDGET / 3);
/** The fuller read's own timeout, shorter than a read the answer needs: it
 * is an extra, dropped when slow. An object, so a test can shorten it. */
export const fullerRead = { timeoutMs: 8_000 };
/** The cells a call with tab, start_row, or max_rows may give in one page:
 * as many as the answer budget could carry at three characters a cell. The
 * read asks for more rows past the page, to see what follows. */
export const RANGED_READ_CELLS = Math.ceil(ANSWER_BUDGET / 3);
/** What a page that met blank rows says about where the data ends: the read
 * cannot know it without reading the rest, and sheets_get_metadata with
 * include_used reports it for every tab. */
export const DATA_END_NOTE =
  "Where this tab's data ends is not known from this read; sheets_get_metadata with include_used reports used, the range from A1 to each tab's last row and column holding data.";
/** The fewest rows read past a page to see whether more follow, so a few
 * blank rows inside the data do not end the pages. */
export const LOOKAHEAD_ROWS = 100;
/** Characters of `ranges=` query per values.batchGet, so a workbook of many
 * long tab names never asks for a URL Google refuses as too long. */
export const RANGE_QUERY_PER_CALL = 6_000;
/** The overall time sheets_get_metadata's include_used may spend reading
 * values, under the gateway's 60 second limit: the batches are read in turn,
 * each with what is left as its timeout, and the tabs not read by then are
 * named. An object, so a test can shorten it. */
export const usedRead = { budgetMs: 40_000 };

/** The longest one of those batches may take, however much budget is left. */
const BATCH_TIMEOUT_MS = 30_000;

/** Whether a call ended because its own time was up: the transport's words
 * for a request that got no answer in time, or the bare timeout when it came
 * while the answer was being read. */
const isTimeout = (err: unknown): boolean =>
  err instanceof Error && (err.name === "TimeoutError" || err.message.includes("timed out (ETIMEDOUT)"));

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
type TabRead = TabValues | { failed: unknown } | { notRead: true } | undefined;

const hasGrid = (t: SheetTabProperties) => Boolean(t.gridProperties);
const gridCells = (t: SheetTabProperties) => (t.gridProperties?.rowCount ?? 0) * (t.gridProperties?.columnCount ?? 0);

/** Every grid tab's values, by tab index (undefined for a tab with no grid),
 * in as few values.batchGet calls as the grid sizes allow. A failed call
 * marks its own tabs failed and does not stop the others. */
export async function readTabValues(
  client: GwsClient,
  spreadsheetId: unknown,
  tabs: SheetTabProperties[],
  budgetMs = Infinity
): Promise<TabRead[]> {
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
  const deadline = Date.now() + budgetMs;
  for (const group of groups) {
    const ranges = group.map((i) => quoteTabForRange(tabs[i].title ?? ""));
    const left = deadline - Date.now();
    if (left <= 0) {
      for (const i of group) out[i] = { notRead: true };
      continue;
    }
    try {
      const result = await client.api("sheets", "spreadsheets.values", "batchGet", {
        params: { spreadsheetId, ranges },
        // Within the budget: each batch has what is left as its timeout and
        // is not retried on a rate refusal, so the batches together never
        // pass it.
        ...(Number.isFinite(left) ? { timeoutMs: Math.min(left, BATCH_TIMEOUT_MS), noRateRetry: true } : {}),
      });
      // The API answers in the order the ranges were asked for.
      const valueRanges = ((result.data as { valueRanges?: Array<{ range?: string; values?: string[][] }> } | undefined)?.valueRanges ?? []);
      group.forEach((i, j) => {
        const vr = valueRanges[j];
        out[i] = vr ? { echo: typeof vr.range === "string" ? vr.range : ranges[j], values: vr.values ?? [] } : { failed: new Error("no value range answered") };
      });
    } catch (err) {
      // A call cut short by the budget is a tab not read, not a failure. The
      // timeout itself says so when what was left of the budget set it: its
      // timer can fire just before the clock reaches the deadline.
      const cut = Date.now() >= deadline || (left <= BATCH_TIMEOUT_MS && isTimeout(err));
      for (const i of group) out[i] = cut ? { notRead: true } : { failed: err };
    }
  }
  return out;
}

/** One value range from a values.get answer, checked: an answer that is not
 * an object with `values` as rows (a non-JSON body, a changed shape) is
 * thrown, so the caller handles it as any failed read. */
function valueRangeOf(data: unknown, asked: string): TabValues {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`Google answered ${asked} with something that is not a value range.`);
  }
  const { range, values } = data as { range?: unknown; values?: unknown };
  if (values !== undefined && !(Array.isArray(values) && values.every((r) => Array.isArray(r)))) {
    throw new Error(`Google answered ${asked} with values that are not rows of cells.`);
  }
  const rows = ((values ?? []) as unknown[][]).map((r) => r.map((v) => (v === null || v === undefined ? "" : String(v))));
  return { echo: typeof range === "string" ? range : asked, values: rows };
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
): Promise<{ used: Array<string | null | undefined>; failure?: string; notRead?: string[] }> {
  const reads = await readTabValues(client, spreadsheetId, tabs, usedRead.budgetMs);
  const failed = reads.filter((r): r is { failed: unknown } => Boolean(r && "failed" in r));
  const used = reads.map((r) => (r && "values" in r ? usedOf(r) : undefined));
  const notRead = tabs.flatMap((t, i) => (reads[i] && "notRead" in reads[i] ? [t.title ?? ""] : []));
  const out: { used: Array<string | null | undefined>; failure?: string; notRead?: string[] } = { used };
  if (notRead.length > 0) out.notRead = notRead;
  if (failed.length > 0) {
    const gridTabs = tabs.filter(hasGrid).length;
    const reason = errorMessage(failed[0].failed).slice(0, 300);
    out.failure = `The used range of ${failed.length} of ${gridTabs} tabs could not be read, so those tabs have no used: ${reason}`;
  }
  return out;
}

/* ---------- origin/main's read, kept for when the fuller read fails ---------- */

/** The sheet's tabs and the read tab's grid against what was read, as
 * origin/main reported them. The tab read is the one the values answer
 * names; a range with no tab name reads the first visible tab. */
export function sheetCoverage(tabs: SheetTabProperties[], readRange: unknown): CoverageParts {
  const at = tabReadIndex(tabs, readRange);
  const read = tabs[at];
  const grid = read?.gridProperties;
  return {
    tabs: tabsCoverage(tabs, at),
    ...(grid
      ? { grid: { columns: grid.columnCount ?? 0, rows: grid.rowCount ?? 0, returned: typeof readRange === "string" && readRange ? readRange : OLD_RANGE } }
      : {}),
  };
}

/** The tab a values answer names, by index; the first visible tab when it
 * names none, as a range with no tab name reads that tab. */
function tabReadIndex(tabs: SheetTabProperties[], readRange: unknown): number {
  const named = tabOfRange(readRange);
  const at = named === undefined ? -1 : tabs.findIndex((t) => t.title === named);
  return at !== -1 ? at : Math.max(0, tabs.findIndex((t) => !t.hidden));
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

/** The tab properties, with the mask origin/main sent. */
async function readTabProperties(client: GwsClient, spreadsheetId: unknown, timeoutMs?: number): Promise<SheetTabProperties[]> {
  const result = await client.api("sheets", "spreadsheets", "get", {
    params: { spreadsheetId, fields: SHEET_TAB_FIELDS },
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  return ((result.data as { sheets?: { properties?: SheetTabProperties }[] } | undefined)?.sheets ?? []).map((s) => s.properties ?? {});
}

/** Every tab with its hidden flag and grid, and `used` for the tab read
 * when its whole grid was read (`used` undefined leaves it out). */
function tabList(tabs: SheetTabProperties[], at: number, used: string | null | undefined): TabListEntry[] {
  return tabs.map((t, i) => ({
    title: t.title ?? "",
    hidden: t.hidden === true,
    ...(t.gridProperties ? { rows: t.gridProperties.rowCount ?? 0, columns: t.gridProperties.columnCount ?? 0 } : {}),
    ...(i === at && used !== undefined ? { used } : {}),
  }));
}

/** A call made the old way. See the header: origin/main's two requests in
 * parallel, then at most one bounded extra read, dropped when slow. */
async function readOldWay(client: GwsClient, spreadsheetId: unknown, fitsCap: (chars: number) => boolean): Promise<WorkbookRead> {
  // origin/main's two requests, in its order, in parallel; a failed tab
  // properties call does not fail the read, as on origin/main.
  const [old, props] = await Promise.all([
    readSheetValues(client, spreadsheetId, OLD_RANGE),
    readTabProperties(client, spreadsheetId).then(
      (sheets) => ({ sheets }),
      (err: unknown) => ({ failed: err })
    ),
  ]);
  const oldRows = old.values as string[][];
  if (!("sheets" in props)) return { content: oldRows, coverage: { unavailable: unavailable("tab list", props.failed) } };

  const tabs = props.sheets;
  const coverage = sheetCoverage(tabs, old.range);
  const at = tabReadIndex(tabs, old.range);
  const grid = tabs[at]?.gridProperties;
  if (!grid) return { content: oldRows, coverage };
  const title = tabs[at].title ?? "";
  const gridColumns = grid.columnCount ?? 0;
  const gridRows = grid.rowCount ?? 0;
  const echo = typeof old.range === "string" ? old.range : OLD_RANGE;
  const within = gridColumns <= OLD_COLUMNS && gridRows <= OLD_ROWS;
  const m0 = oldRows.length;
  const O = sums(oldRows.map(rowChars));
  const oldChars = arrayChars(O[m0], m0);

  if (!fitsCap(oldChars)) {
    // origin/main's answer exactly: coveredResponse cuts it at the cap and
    // puts coverage in a part of its own. next reaches what the cut, and
    // the columns past Z, left out.
    coverage.tab_list = tabList(tabs, at, within ? usedOf({ echo, values: oldRows }) : undefined);
    coverage.next = { tab: title, start_row: 1 };
    return { content: oldRows, coverage };
  }
  if (within) {
    // The grid lies inside A1:Z1000: origin/main's read was the whole tab.
    coverage.tab_list = tabList(tabs, at, usedOf({ echo, values: oldRows }));
    return { content: oldRows, coverage };
  }

  // The bounded extra: the grid's columns, as many rows as FULLER_READ_CELLS
  // allows, its own short timeout, no retry on a rate refusal.
  const lastRow = Math.min(gridRows, Math.max(1, Math.floor(FULLER_READ_CELLS / gridColumns)));
  const range = `${quoteTabForRange(title)}!A1:${columnLetters(gridColumns)}${lastRow}`;
  let win: TabValues;
  try {
    const result = await client.api("sheets", "spreadsheets.values", "get", {
      params: { spreadsheetId, range },
      timeoutMs: fullerRead.timeoutMs,
      noRateRetry: true,
    });
    // Checked inside the guard: an unexpected answer drops the extra read.
    win = valueRangeOf(result.data, range);
  } catch (err) {
    coverage.tab_list = tabList(tabs, at, undefined);
    coverage.rest_unread = `The rest of the tab was not read: ${errorMessage(err).slice(0, 300)}`;
    coverage.next = { tab: title, start_row: 1 };
    return { content: oldRows, coverage };
  }

  const wholeGrid = lastRow >= gridRows;
  const values = win.values;
  const n = values.length;
  const width = widthOf(values);
  const F = sums(values.map((r) => rowChars(pad(r, width))));
  coverage.tab_list = tabList(tabs, at, wholeGrid ? usedOf(win) : undefined);
  // Rows 1..k in full, k+1..m0 as origin/main returned them.
  const charsAt = (k: number) => arrayChars(F[k] + (O[m0] - O[Math.min(k, m0)]), Math.max(k, m0));
  const ok = (k: number) => charsAt(k) - oldChars <= ANSWER_BUDGET && fitsCap(charsAt(k));
  let k = 0;
  while (k < n && ok(k + 1)) k++;
  const content = [...values.slice(0, k).map((r) => pad(r, width)), ...oldRows.slice(k, m0)];
  const prefix = tabPrefix(win.echo);
  // grid.returned stays origin/main's echo of its own read, and complete
  // keeps origin/main's meaning with it (HQ, PR 301). What the extra read
  // adds goes in new keys: also_returned when content holds more than
  // origin/main's, whole_tab when every cell of the tab is in content.
  if (k > 0 && JSON.stringify(content) !== JSON.stringify(oldRows)) {
    coverage.also_returned = `${prefix}!A1:${columnLetters(gridColumns)}${k}`;
  }
  if (wholeGrid && k === n) coverage.whole_tab = true;
  if (k < n || !wholeGrid) {
    coverage.rows = {
      ...(wholeGrid ? { total: n } : {}),
      start_row: 1,
      end_row: Math.max(k, m0),
      ...(k < m0 ? { narrow: { start_row: k + 1, end_row: m0 } } : {}),
    };
    coverage.next = { tab: title, start_row: k + 1 };
  }
  return { content, coverage };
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

/** Reads one tab of a workbook. Throws WorkbookArgumentError on a tab or a
 * row it cannot serve. */
export async function readWorkbook(client: GwsClient, spreadsheetId: unknown, args: WorkbookReadArgs, shape: WorkbookShape): Promise<WorkbookRead> {
  const { tab, startRow, maxRows } = checkWorkbookArgs(args);
  const oldWay = tab === undefined && startRow === undefined && maxRows === undefined;
  const envelope = JSON.stringify(shape([])).length - 2;
  const fitsCap = (chars: number) => envelope + chars <= MAX_RESPONSE_SIZE;
  if (oldWay) return readOldWay(client, spreadsheetId, fitsCap);

  // An opt-in call reads with short timeouts, so its worst case stays under
  // the gateway's 60 seconds: the tab properties, three attempts of 8
  // seconds and 8 seconds of rate waits (32 s), then one values read of 8
  // seconds, not retried (40 s in all).
  const tabs = await readTabProperties(client, spreadsheetId, fullerRead.timeoutMs);
  const at = tab !== undefined ? findTab(args.tool, tabs, tab) : tabs.findIndex((t) => !t.hidden && hasGrid(t));
  if (at === -1) throw new WorkbookArgumentError(`${args.tool}: the spreadsheet has no visible tab with cells to read.`);
  const title = tabs[at].title ?? "";
  const grid = tabs[at].gridProperties ?? {};
  const gridColumns = Math.max(grid.columnCount ?? 0, 1);
  const gridRows = grid.rowCount ?? 0;
  const s = startRow ?? 1;
  // Past the grid is refused; past the data, inside the grid, is an empty
  // answer, so a next given before the end of the data was known still works.
  if (s > Math.max(gridRows, 1)) {
    throw new WorkbookArgumentError(`${args.tool}: start_row is ${s}, and the tab ${JSON.stringify(title)} has ${gridRows} rows.`);
  }

  // Only this tab, and only a bounded range of it: the grid's columns, rows
  // from start_row, as many as the budget could carry (RANGED_READ_CELLS at
  // three characters a cell) or max_rows, whichever is fewer, then rows to
  // see whether more follow (as many again, at least LOOKAHEAD_ROWS, never
  // more than the budget's rows), so a blank row inside the data does not
  // end the pages. Never the whole tab. Its own timeout; a failure is the
  // answer, in the transport's words, since an opt-in call has no old
  // answer to fall back to.
  const budgetRows = Math.max(1, Math.floor(RANGED_READ_CELLS / gridColumns));
  const pageRows = Math.min(maxRows ?? Infinity, budgetRows);
  const lookahead = Math.min(budgetRows, Math.max(pageRows, LOOKAHEAD_ROWS));
  const readTo = Math.max(s, Math.min(gridRows, s + pageRows + lookahead - 1));
  const range = `${quoteTabForRange(title)}!A${s}:${columnLetters(gridColumns)}${readTo}`;
  const result = await client.api("sheets", "spreadsheets.values", "get", {
    params: { spreadsheetId, range },
    timeoutMs: fullerRead.timeoutMs,
    noRateRetry: true,
  });
  const read = valueRangeOf(result.data, range);
  const values = read.values;
  const n = values.length;
  const reachedEnd = readTo >= gridRows;
  const prefix = tabPrefix(read.echo);
  // Rows this page may hold: those with data, up to pageRows.
  const span = Math.min(n, pageRows);
  const width = widthOf(values.slice(0, span));
  const full = values.slice(0, span).map((r) => pad(r, width));
  const F = sums(full.map(rowChars));
  const coverage: CoverageParts = {
    tabs: tabsCoverage(tabs, at),
    tab_list: tabList(tabs, at, s === 1 && reachedEnd ? usedOf(read) : undefined),
    grid: { columns: grid.columnCount ?? 0, rows: gridRows, returned: read.echo },
  };
  // The last row holding data: known when the read reached the grid's end
  // and either found data (the values are trimmed to it) or started at row
  // 1 (an empty tab, 0). A read from past row 1 that found nothing does not
  // know where the data before it ends, so it says nothing.
  const total = reachedEnd && (n > 0 || s === 1) ? s - 1 + n : undefined;
  const withMax = (row: number) => ({ tab: title, start_row: row, ...(maxRows !== undefined ? { max_rows: maxRows } : {}) });
  const settle = (taken: number) => {
    const to = s + taken - 1;
    const block = taken > 0 && width > 0 ? `${prefix}!A${s}:${columnLetters(width)}${to}` : undefined;
    coverage.rows = { ...(total !== undefined ? { total } : {}), start_row: s, end_row: to, ...(block ? { range: block } : {}) };
    // What content holds: the whole range read when all of it came back,
    // else the rows held, across the grid.
    const whole = s === 1 && reachedEnd && taken === n;
    coverage.grid = { ...coverage.grid!, returned: whole ? read.echo : `${prefix}!A${s}:${columnLetters(gridColumns)}${Math.max(to, s)}` };
  };

  if (span > 0 && !fitsCap(arrayChars(F[1], 1))) {
    // This row alone passes the cap: named, and next moves past it.
    coverage.full_form_too_large = { start_row: s };
    settle(0);
    coverage.rangePartial = true;
    if (n > 1) coverage.next = withMax(s + 1);
    else if (!reachedEnd) coverage.next = withMax(readTo + 1);
    return { content: [], coverage };
  }
  // Whole rows in full while the content stays within the budget and the
  // cap (the first row always).
  let taken = 0;
  while (taken < span) {
    const chars = arrayChars(F[taken + 1], taken + 1);
    if (taken > 0 && (chars > ANSWER_BUDGET || !fitsCap(chars))) break;
    taken++;
  }
  settle(taken);
  // Rows follow when the budget stopped the page or data lies past it in
  // what was read: next is the row after the page. When nothing past the
  // page holds data but the read stopped before the grid's end, the rows to
  // readTo are blank and named in rows.blank, and next skips them to the
  // first row not read, so following next reaches every cell and an answer
  // that is not complete always carries a next that moves on.
  if (taken < span || n > taken) {
    coverage.next = withMax(s + taken);
  } else if (!reachedEnd) {
    if (s + taken <= readTo) coverage.rows = { ...coverage.rows!, blank: { start_row: s + taken, end_row: readTo } };
    coverage.data_end = DATA_END_NOTE;
    coverage.next = withMax(readTo + 1);
  }
  coverage.rangePartial = s > 1 || coverage.next !== undefined;
  return { content: full.slice(0, taken), coverage };
}
