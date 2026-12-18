---
title: "Reading a Google Sheet now returns every row and column that holds data, and names every tab"
date: "2026-12-18"
tags: ["sheets", "drive", "gws-mcp"]
connector: "google-workspace"
---

Reading a spreadsheet now returns more content by default. `drive_read_file` on a Google Sheet or
an Excel file used to return the first visible tab up to column Z and row 1000, and the change on
December 14 made it say what that left out. Now it returns the rest.

**Every row and column that holds data comes back.** `content` is still the tab's rows of cell
values, and the cells it returned before are still there, in the same places. Columns past Z and
rows past 1000 follow, up to 100,000 more characters in one answer. A1:Z1000 is read as it was
before; the rest is one more bounded read with a short timeout, and when it is slow or fails the
answer is the one it gave before, with `coverage.rest_unread` saying why.

**Every tab is named, and the tab read says where its data ends.** `coverage.tab_list` lists each
tab with whether it is hidden and its grid size, and gives the tab read `used`, the range from A1
to its last row and column holding data, such as `Wide!A1:AD1100`. Only the tab returned is read,
so a read costs no more for the other tabs a workbook holds.

**`sheets_get_metadata` can say where each tab's data ends.** Called as before, it makes the same
request and gives the same answer. With `include_used: true`, each tab also has `used`; that reads
the tabs' values to find it, and still returns no cell.

**Another tab, and a range of rows.** `tab` names a tab by its title, a hidden one included.
`start_row` and `max_rows` read a range of rows. These reads also ask Google for a bounded range,
never the whole tab.

**A long tab comes in parts that pick up where the last one stopped.** When a tab is past what one
answer holds, the answer stops after a whole row, and `coverage.next` holds the `tab` and
`start_row` of the next call. Rows that came with columns A to Z only are named in
`coverage.rows.narrow`, and the next call returns them in full. Nothing is cut without saying so.

**What the old keys say is unchanged.** On a read without `tab`, `start_row`, or `max_rows`,
`coverage.grid.returned` and `complete` mean what they did. `coverage.also_returned` names what the
answer holds past A1:Z1000, and `coverage.whole_tab` is true when every cell of the tab came back.

`sheets_read` is unchanged.

See the [Drive page](/docs/drive) and the [Sheets page](/docs/sheets).
