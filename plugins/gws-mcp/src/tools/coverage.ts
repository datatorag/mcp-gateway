import { capText, textResponse } from "./response.js";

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

/** What a read found and did not return, by kind, with zeros, for the kinds
 * that apply to the file. */
export type SkippedCounts = Record<string, number>;

/** What a reader knows; the builder adds `complete` and `truncated`.
 * `unavailable` says a count could not be made (its call failed), which
 * makes the read not known to be complete. */
export interface CoverageParts {
  tabs?: TabsCoverage;
  grid?: GridCoverage;
  skipped?: SkippedCounts;
  unavailable?: string;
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
 * read, a count could not be made, or the answer was cut. */
export function buildCoverage(parts: CoverageParts, truncated: boolean): Coverage {
  const skippedAny = Object.values(parts.skipped ?? {}).some((n) => n > 0);
  const tabsLeft = parts.tabs ? parts.tabs.total > parts.tabs.returned : false;
  const gridLeft = parts.grid ? gridBeyondRead(parts.grid) : false;
  const complete = !skippedAny && !tabsLeft && !gridLeft && !parts.unavailable && !truncated;
  return {
    complete,
    ...(parts.tabs ? { tabs: parts.tabs } : {}),
    ...(parts.grid ? { grid: parts.grid } : {}),
    ...(parts.skipped ? { skipped: parts.skipped } : {}),
    ...(parts.unavailable ? { unavailable: parts.unavailable } : {}),
    truncated,
  };
}

/** The answer with its coverage block. When the answer fits the size cap it
 * is one JSON object with `coverage` as its last key. When it does not, the
 * answer is cut where `jsonResponse` cuts it and the block, marked truncated,
 * follows in a part of its own, so a cut answer still says it was cut. */
export function coveredResponse(data: Record<string, unknown>, parts: CoverageParts) {
  const capped = capText(JSON.stringify(data, null, 2));
  if (!capped.truncated) {
    return textResponse(JSON.stringify({ ...data, coverage: buildCoverage(parts, false) }, null, 2));
  }
  const block = JSON.stringify({ coverage: buildCoverage(parts, true) }, null, 2);
  return { content: [{ type: "text" as const, text: capped.text }, { type: "text" as const, text: block }] };
}

/** The words for a count that could not be made. */
export function unavailable(what: string, err: unknown): string {
  const reason = (err instanceof Error ? err.message : String(err)).slice(0, 300);
  return `The ${what} could not be read, so it is not counted here: ${reason}`;
}
