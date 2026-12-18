import { vi } from "vitest";

/* A small stand-in for the Sheets API, answering the calls the workbook
 * reads make (spreadsheets.get, values.get, values.batchGet, and
 * values.batchGetByDataFilter) from one model
 * of a spreadsheet, so an old read and a new read of the same fixture see the
 * same cells. The answers follow the API reference's shapes:
 *
 *  - values.get and each values.batchGet entry echo the range read, with the
 *    tab named as Google names it (quoted only when it has to be), and hold
 *    `values` trimmed the way the API trims them: trailing empty cells of a
 *    row and trailing empty rows are left out, an empty row in the middle is
 *    `[]`, and a range with no data has no `values` key at all.
 *  - a range past the tab's grid is refused with "exceeds grid limits", and a
 *    tab name that is not quoted and looks like a cell (Tab1) is read as one,
 *    as Google reads it (both measured live; see the design note).
 *  - a cell holds what FORMATTED_VALUE returns: a formula's displayed result,
 *    and a merged range's value in its top-left cell only, the rest empty.
 *  - an OBJECT sheet (a chart sheet) has no gridProperties and no cells.
 *
 * It routes on the request, never on call order. */

export interface ModelTab {
  title: string;
  sheetId: number;
  hidden?: boolean;
  /** No grid: a chart sheet. */
  object?: boolean;
  rows: number;
  columns: number;
  frozenRows?: number;
  /** Displayed values, row by row; "" or a missing cell is empty. */
  cells: string[][];
}

export interface ModelSheet {
  spreadsheetId: string;
  title: string;
  tabs: ModelTab[];
}

export const GOOGLE_SHEET = "application/vnd.google-apps.spreadsheet";
export const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const refusal = (message: string) => json({ error: { code: 400, message, status: "INVALID_ARGUMENT" } }, 400);

export function columnLetters(n: number): string {
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}
function columnNumber(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

/** The tab name as Google echoes it: bare when it is a plain word that does
 * not look like a cell, quoted otherwise. */
export function echoTab(title: string): string {
  const plain = /^[A-Za-z_][A-Za-z0-9_]*$/.test(title) && !/^[A-Za-z]{1,3}[0-9]+$/.test(title);
  return plain ? title : `'${title.replace(/'/g, "''")}'`;
}

/** The window an A1 range names on a tab, 1-based and inclusive. */
function windowOf(cells: string | undefined, tab: ModelTab): { r1: number; c1: number; r2: number; c2: number } | string {
  if (cells === undefined) return { r1: 1, c1: 1, r2: tab.rows, c2: tab.columns };
  const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/i.exec(cells);
  if (!m) return `Unable to parse range: ${cells}`;
  const w = { c1: columnNumber(m[1]), r1: Number(m[2]), c2: columnNumber(m[3] ?? m[1]), r2: Number(m[4] ?? m[2]) };
  if (w.c2 > tab.columns || w.r2 > tab.rows) return `Range (${cells}) exceeds grid limits. Max rows: ${tab.rows}, max columns: ${tab.columns}`;
  return w;
}

/** Splits "'Q1 data'!A1:B2", "Tab!A1", "'Tab1'", "A1:Z1000". */
function splitRange(range: string): { tab?: string; cells?: string } {
  const quoted = /^'((?:[^']|'')*)'(?:!(.*))?$/.exec(range);
  if (quoted) return { tab: quoted[1].replace(/''/g, "'"), cells: quoted[2] || undefined };
  const bang = range.lastIndexOf("!");
  if (bang !== -1) return { tab: range.slice(0, bang), cells: range.slice(bang + 1) || undefined };
  return { cells: range };
}

/** One value range as values.get answers it. */
export function valueRange(model: ModelSheet, range: string): { body: Record<string, unknown> } | { error: string } {
  const { tab: named, cells } = splitRange(range);
  let tab: ModelTab | undefined;
  let cellPart = cells;
  if (named !== undefined) {
    tab = model.tabs.find((t) => t.title === named);
    if (!tab) return { error: `Unable to parse range: ${range}` };
  } else {
    // A bare word that is a tab's title reads that tab; one that looks like a
    // cell is a cell (so an unquoted Tab1 is column TAB, row 1).
    const asTab = model.tabs.find((t) => t.title === cells);
    if (asTab && !/^[A-Za-z]{1,3}[0-9]+$/.test(cells ?? "")) {
      tab = asTab;
      cellPart = undefined;
    } else {
      tab = model.tabs.find((t) => !t.hidden && !t.object);
    }
  }
  if (!tab || tab.object) return { error: `Unable to parse range: ${range}` };
  const w = windowOf(cellPart, tab);
  if (typeof w === "string") return { error: w };
  const echo = `${echoTab(tab.title)}!${columnLetters(w.c1)}${w.r1}:${columnLetters(w.c2)}${w.r2}`;
  const rows: string[][] = [];
  for (let r = w.r1; r <= w.r2; r++) {
    const src = tab.cells[r - 1] ?? [];
    const row = src.slice(w.c1 - 1, w.c2).map((v) => v ?? "");
    while (row.length > 0 && row[row.length - 1] === "") row.pop();
    rows.push(row);
  }
  while (rows.length > 0 && rows[rows.length - 1].length === 0) rows.pop();
  return { body: { range: echo, majorDimension: "ROWS", ...(rows.length > 0 ? { values: rows } : {}) } };
}

/** spreadsheets.get. The drive_read_file mask gets the three properties it
 * names; any other mask gets the full properties. */
export function spreadsheetGet(model: ModelSheet, fields: string | null): Record<string, unknown> {
  const narrow = fields === "sheets.properties(title,hidden,gridProperties)";
  const sheets = model.tabs.map((t, index) => {
    const grid = t.object
      ? undefined
      : { rowCount: t.rows, columnCount: t.columns, ...(t.frozenRows ? { frozenRowCount: t.frozenRows } : {}) };
    const properties = narrow
      ? { title: t.title, ...(t.hidden ? { hidden: true } : {}), ...(grid ? { gridProperties: grid } : {}) }
      : {
          sheetId: t.sheetId,
          title: t.title,
          index,
          sheetType: t.object ? "OBJECT" : "GRID",
          ...(t.hidden ? { hidden: true } : {}),
          ...(grid ? { gridProperties: grid } : {}),
        };
    return { properties };
  });
  if (narrow) return { sheets };
  return {
    spreadsheetId: model.spreadsheetId,
    spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${model.spreadsheetId}/edit`,
    properties: { title: model.title, locale: "en_US", timeZone: "America/Los_Angeles" },
    sheets,
  };
}

export type Sent = { method: string; url: URL };

/** Stubs fetch with the model behind the Sheets calls and Drive's metadata
 * naming the file. `mimeType` XLSX serves a converted copy (copy, then
 * delete), as drive_read_file reads an Excel file. `override` answers first
 * (it may wait, and it sees the request's abort signal)
 * when it returns a response. */
export function serveWorkbook(
  model: ModelSheet,
  mimeType = GOOGLE_SHEET,
  override?: (req: Sent, signal?: AbortSignal | null) => Response | undefined | Promise<Response | undefined>
) {
  const sent: Sent[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = { method: (init?.method ?? "GET").toUpperCase(), url: new URL(String(input)) };
    sent.push(req);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { dataFilters?: Array<{ a1Range?: string }> }) : {};
    const over = await override?.(req, init?.signal);
    if (over) return over;
    const { url, method } = req;
    const path = decodeURIComponent(url.pathname);
    if (url.hostname === "sheets.googleapis.com") {
      if (path.endsWith("/values:batchGet")) {
        const valueRanges: unknown[] = [];
        for (const range of url.searchParams.getAll("ranges")) {
          const one = valueRange(model, range);
          if ("error" in one) return refusal(one.error);
          valueRanges.push(one.body);
        }
        return json({ spreadsheetId: model.spreadsheetId, valueRanges });
      }
      if (path.endsWith("/values:batchGetByDataFilter")) {
        const valueRanges: unknown[] = [];
        for (const filter of body.dataFilters ?? []) {
          const one = valueRange(model, filter.a1Range ?? "");
          if ("error" in one) return refusal(one.error);
          valueRanges.push({ valueRange: one.body, dataFilters: [filter] });
        }
        return json({ spreadsheetId: model.spreadsheetId, valueRanges });
      }
      const values = /\/values\/(.+)$/.exec(path);
      if (values) {
        const one = valueRange(model, values[1]);
        return "error" in one ? refusal(one.error) : json(one.body);
      }
      return json(spreadsheetGet(model, url.searchParams.get("fields")));
    }
    if (method === "POST" && path.endsWith("/copy")) return json({ id: model.spreadsheetId, mimeType: GOOGLE_SHEET });
    if (method === "DELETE") return new Response(null, { status: 204 });
    return json({ name: model.title, mimeType });
  });
  return sent;
}

/** A tab of `rows` by `columns` cells, each cell made by `cell`. */
export function filledTab(
  title: string,
  sheetId: number,
  size: { rows: number; columns: number; gridRows?: number; gridColumns?: number },
  cell: (r: number, c: number) => string
): ModelTab {
  return {
    title,
    sheetId,
    rows: size.gridRows ?? Math.max(size.rows, 1000),
    columns: size.gridColumns ?? Math.max(size.columns, 26),
    cells: Array.from({ length: size.rows }, (_, r) => Array.from({ length: size.columns }, (_, c) => cell(r, c))),
  };
}
