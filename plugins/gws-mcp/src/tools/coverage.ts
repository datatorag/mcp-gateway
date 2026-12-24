import { capText, textResponse, toJson, type JsonStyle } from "./response.js";

/* GWS step 1, item 2: every read says what it left out. One block, built
 * here and nowhere else, so drive_read_file, docs_get, and slides_get cannot
 * drift apart. It goes beside the answer's own keys as `coverage`; nothing
 * existing is renamed or removed. `complete` and `truncated` are always
 * present; `tabs`, `grid`, and `skipped` only where they apply to the file. */

/** The tabs of the file against the one tab read. A hidden tab is named with
 * " (hidden)". */
export interface TabsCoverage {
  total: number;
  returned: number;
  not_returned: string[];
}

/** The tab's grid size (not where its data ends) against the A1 range read. */
export interface GridCoverage {
  columns: number;
  rows: number;
  returned: string;
}

/** The part of a document tab a ranged read asked for, against where the
 * tab's body ends. Not complete when it starts after the body's start or
 * ends before its end. */
export interface RangeCoverage {
  start_index: number;
  end_index: number;
  total_end_index: number;
  /** What lies outside the range, by kind. `skipped` keeps counting only
   * what was left out inside it, as it always has, so pages summed count
   * each thing once. */
  outside?: SkippedCounts;
}

/** The slides of a deck against the ones read (GWS step 2): the deck's
 * count, and the first and last slide numbers (1-based) this answer holds.
 * `outline_only` names the slides at the end of the answer that came with
 * their placeholder and text elements only, because their tables, groups,
 * notes, and picture counts did not fit under the size cap; skipped counts
 * what they left out, and next reads them again in full. */
export interface SlidesCoverage {
  total: number;
  start_slide: number;
  end_slide: number;
  outline_only?: { start_slide: number; end_slide: number };
}

/** One tab of a workbook (GWS step 2): its title, whether it is hidden, its
 * grid size (none for a chart sheet), and `used`, the range from A1 to its
 * last row and column holding data, null when it holds none, absent when its
 * values were not read. */
export interface TabListEntry {
  title: string;
  hidden: boolean;
  rows?: number;
  columns?: number;
  used?: string | null;
}

/** The rows of a workbook tab this answer holds (GWS step 2), 1-based and
 * inclusive, against the rows holding data (`total`), with the A1 address of
 * the block. `narrow` names the rows at the end that came with columns A to Z
 * only, as before, because their other columns did not fit the answer
 * budget; next reads them again in full. */
export interface RowsCoverage {
  /** The last row holding data, 0 for an empty tab. Absent when the read
   * does not know it: it stopped before the end of the tab's grid, or it
   * started past row 1 and found no data. */
  total?: number;
  start_row: number;
  end_row: number;
  range?: string;
  narrow?: { start_row: number; end_row: number };
  /** Rows read past the page and found blank: next skips them. */
  blank?: { start_row: number; end_row: number };
}

/** What a read found and did not return, by kind, with zeros, for the kinds
 * that apply to the file. */
export type SkippedCounts = Record<string, number>;

/** What a reader knows; the builder adds `complete` and `truncated`.
 * `unavailable` says a count could not be made (its call failed), which
 * makes the read not known to be complete. */
export interface CoverageParts {
  tabs?: TabsCoverage;
  grid?: GridCoverage;
  range?: RangeCoverage;
  slides?: SlidesCoverage;
  /** Every tab of a workbook, with its grid and used range. */
  tab_list?: TabListEntry[];
  rows?: RowsCoverage;
  /** A range content also holds beside grid.returned, when content is not
   * one rectangle: the rows given past column Z (GWS step 2). */
  also_returned?: string;
  /** Why the rest of a workbook tab was not read on a call made the old way:
   * the bounded extra read was slow or failed, so the answer is the read as
   * it was before (GWS step 2). */
  rest_unread?: string;
  /** On a call made the old way, true when every cell of the tab is in
   * content (the extra read covered the whole grid). grid.returned and
   * complete keep the old meaning beside it (GWS step 2). */
  whole_tab?: boolean;
  /** On a page that met blank rows, a sentence: where the tab's data ends
   * is not known from the read, and the tool that reports it (GWS step 2). */
  data_end?: string;
  /** True when the range leaves out part of the body (judged by the reader,
   * which knows where the body starts). */
  rangePartial?: boolean;
  skipped?: SkippedCounts;
  unavailable?: string;
  /** The exact arguments of the call that continues this read, when the
   * answer budget or the size cap stopped it at a boundary (GWS step 2). */
  next?: Record<string, unknown>;
  /** The reader stopped at a boundary because the answer reached the size
   * cap: reported as `truncated`, as a cut answer always has been. */
  cut?: boolean;
  /** Where a one-tab read at the size cap went on with paragraph text only,
   * so every paragraph the read returned before step 2 is still returned;
   * `next` returns the rest from there. */
  paragraphs_only_from?: number;
  /** A part whose fuller form is over the size cap on its own, returned in
   * its old form; no call returns it whole, so `next` moves past it. A
   * document names its positions, a deck its slide, a workbook its row. */
  full_form_too_large?: { start_index: number; end_index: number } | { start_slide: number } | { start_row: number };
  /** The temporary Google copy an Office file was read from, when Drive did
   * not confirm its delete: it may still be in My Drive. It says nothing
   * about the read, which is as complete as it would have been. */
  temp_copy_left?: { id: string };
}

export interface Coverage extends CoverageParts {
  complete: boolean;
  truncated: boolean;
}

/** The last column and row an A1 range reaches ("Tab!A1:Z1000" is 26 and
 * 1000), or undefined when the range does not end in a cell. */
function rangeEnd(a1: string): { columns: number; rows: number } | undefined {
  const cells = a1.slice(a1.lastIndexOf("!") + 1);
  const end = cells.slice(cells.lastIndexOf(":") + 1).toUpperCase();
  const m = /^\$?([A-Z]+)\$?(\d+)$/.exec(end);
  if (!m) return undefined;
  let columns = 0;
  for (const ch of m[1]) columns = columns * 26 + (ch.charCodeAt(0) - 64);
  return { columns, rows: Number(m[2]) };
}

/** True when the grid has a column or a row past the range read. */
function gridBeyondRead(grid: GridCoverage): boolean {
  const end = rangeEnd(grid.returned);
  if (!end) return true;
  return grid.columns > end.columns || grid.rows > end.rows;
}

/** The block: `complete` first, then the parts that apply, then `truncated`.
 * Not complete when anything was skipped, a tab or a cell lies beyond the
 * read, a range left part of the body or deck out, a count could not be made, the
 * budget stopped the read (`next`), or the answer was cut. */
export function buildCoverage(parts: CoverageParts, truncated: boolean): Coverage {
  const skippedAny = Object.values(parts.skipped ?? {}).some((n) => n > 0);
  const tabsLeft = parts.tabs ? parts.tabs.total > parts.tabs.returned : false;
  const gridLeft = parts.grid ? gridBeyondRead(parts.grid) : false;
  const complete =
    !skippedAny &&
    !tabsLeft &&
    !gridLeft &&
    !parts.rangePartial &&
    !parts.unavailable &&
    !parts.next &&
    !parts.full_form_too_large &&
    !parts.rest_unread &&
    !truncated;
  return {
    complete,
    ...(parts.tabs ? { tabs: parts.tabs } : {}),
    ...(parts.tab_list ? { tab_list: parts.tab_list } : {}),
    ...(parts.grid ? { grid: parts.grid } : {}),
    ...(parts.also_returned ? { also_returned: parts.also_returned } : {}),
    ...(parts.rest_unread ? { rest_unread: parts.rest_unread } : {}),
    ...(parts.whole_tab ? { whole_tab: true } : {}),
    ...(parts.data_end ? { data_end: parts.data_end } : {}),
    ...(parts.range ? { range: parts.range } : {}),
    ...(parts.slides ? { slides: parts.slides } : {}),
    ...(parts.rows ? { rows: parts.rows } : {}),
    ...(parts.skipped ? { skipped: parts.skipped } : {}),
    ...(parts.unavailable ? { unavailable: parts.unavailable } : {}),
    ...(parts.next ? { next: parts.next } : {}),
    ...(parts.paragraphs_only_from !== undefined ? { paragraphs_only_from: parts.paragraphs_only_from } : {}),
    ...(parts.full_form_too_large ? { full_form_too_large: parts.full_form_too_large } : {}),
    ...(parts.temp_copy_left ? { temp_copy_left: parts.temp_copy_left } : {}),
    truncated,
  };
}

/** The answer with its coverage block. When the answer fits the size cap it
 * is one JSON object with `coverage` as its last key. When it does not, the
 * answer is cut where `jsonResponse` cuts it and the block, marked truncated,
 * follows in a part of its own, so a cut answer still says it was cut. */
export function coveredResponse(data: Record<string, unknown>, parts: CoverageParts, style: JsonStyle = "pretty") {
  const capped = capText(toJson(data, style));
  if (!capped.truncated) {
    return textResponse(toJson({ ...data, coverage: buildCoverage(parts, Boolean(parts.cut)) }, style));
  }
  const block = toJson({ coverage: buildCoverage(parts, true) }, style);
  return { content: [{ type: "text" as const, text: capped.text }, { type: "text" as const, text: block }] };
}

/** The words for a count that could not be made. */
export function unavailable(what: string, err: unknown): string {
  const reason = (err instanceof Error ? err.message : String(err)).slice(0, 300);
  return `The ${what} could not be read, so it is not counted here: ${reason}`;
}
