---
title: "Reading a Google Sheet now returns every row and column that holds data, and names every tab"
date: "2026-12-17"
tags: ["sheets", "drive", "gws-mcp"]
connector: "google-workspace"
---

Reading a spreadsheet now returns more content by default. `drive_read_file` on a Google Sheet or
an Excel file used to return the first visible tab up to column Z and row 1000, and the change on
December 14 made it say what that left out. Now it returns the rest.

**Every row and column that holds data comes back.** `content` is still the tab's rows of cell
values, and the cells it returned before are still there, in the same places. Columns past Z and
rows past 1000 follow, up to 100,000 more characters in one answer.

**Every tab is named, with where its data ends.** `coverage.tab_list` lists each tab with whether
it is hidden, its grid size, and `used`, the range from A1 to the last row and column holding
data, such as `Wide!A1:AD1100`. `sheets_get_metadata` gives each tab the same `used`. It reads the
tabs' values to find it and still returns no cell.

**Another tab, and a range of rows.** `tab` names a tab by its title, a hidden one included.
`start_row` and `max_rows` read a range of rows.

**A long tab comes in parts that pick up where the last one stopped.** When a tab is past what one
answer holds, the answer stops after a whole row, and `coverage.next` holds the `tab` and
`start_row` of the next call. Rows that came with columns A to Z only are named in
`coverage.rows.narrow`, and the next call returns them in full. Nothing is cut without saying so.

**A fix to what a read said before.** A one-tab sheet whose grid ran past column Z or row 1000 used to report
`complete: false` even when the read returned all of its data, because it judged the grid rather
than the data. A read that returns the whole tab now reports `complete: true`.

`sheets_read` is unchanged.

See the [Drive page](/docs/drive) and the [Sheets page](/docs/sheets).
