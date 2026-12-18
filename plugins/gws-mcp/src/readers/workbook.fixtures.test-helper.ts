import { columnLetters, filledTab, type ModelSheet } from "./workbook.sheets-api.test-helper.js";

/* The workbooks the workbook tests read, as models the Sheets stand-in
 * answers from. */

/** Several tabs within A1:Z1000: a first tab with a formula's result, a
 * merged heading (its value in the top-left cell, the rest empty), an empty
 * cell in the middle of a row, an empty row in the middle, empty trailing
 * columns and rows, quotes and an accent; a tab whose name needs quoting; a
 * hidden tab; and a chart sheet with no grid. Every cell is inside A1:Z1000,
 * so origin/main returned the whole first tab. */
export const NARROW: ModelSheet = {
  spreadsheetId: "wb-narrow",
  title: "Budget été",
  tabs: [
    {
      title: "Summary",
      sheetId: 0,
      rows: 1000,
      columns: 26,
      frozenRows: 1,
      cells: [
        ["Item", "Q1", "Q2", "Total"],
        // D2 is =B2+C2; FORMATTED_VALUE returns its result.
        ["Pens", "3", "4", "7"],
        ["Paper", "10", "", "10"],
        [],
        // A5:C5 merged: the value in A5 only.
        ["Merged heading", "", "", "note"],
        ['Café "quoted"', "", "", ""],
        ["", "", "", ""],
        [],
      ],
    },
    { title: "Q1 data", sheetId: 11, rows: 1000, columns: 26, cells: [["Region", "Sales"], ["West", "1,200"]] },
    { title: "Hidden calc", sheetId: 12, hidden: true, rows: 100, columns: 5, cells: [["secret", "1"]] },
    { title: "Chart1", sheetId: 13, object: true, rows: 0, columns: 0, cells: [] },
  ],
};

/** A first tab 30 columns wide and 1,100 rows long (each cell holds its own
 * A1 address), so origin/main's A1:Z1000 left four columns and a hundred rows
 * out, with a second tab named Tab1, which a range has to quote. */
export const WIDE: ModelSheet = {
  spreadsheetId: "wb-wide",
  title: "Wide",
  tabs: [
    filledTab("Wide", 0, { rows: 1100, columns: 30, gridRows: 1200 }, (r, c) => `${columnLetters(c + 1)}${r + 1}`),
    { title: "Tab1", sheetId: 21, rows: 1000, columns: 26, cells: [["x"]] },
  ],
};

/** A first tab 30 columns wide whose A1:Z1000 block alone passes the 900 KB
 * cap (each cell holds its address padded to 40 characters), so origin/main
 * answered it cut, in two parts. */
export const OVER: ModelSheet = {
  spreadsheetId: "wb-over",
  title: "Over",
  tabs: [
    filledTab("Over", 0, { rows: 1000, columns: 30 }, (r, c) => `${columnLetters(c + 1)}${r + 1}`.padEnd(40, "x")),
    { title: "Other", sheetId: 31, rows: 1000, columns: 26, cells: [["o"]] },
  ],
};
