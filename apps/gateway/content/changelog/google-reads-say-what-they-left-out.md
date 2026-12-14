---
title: "Google Drive, Docs, and Slides reads now say what they left out"
date: "2026-12-14"
tags: ["drive", "docs", "slides", "gws-mcp"]
connector: "google-workspace"
---

A read of a Google file used to look complete even when it was not. Now `drive_read_file`,
`docs_get` in text mode, and `slides_get` add a `coverage` field to the answer that says what the
read left out.

- **Sheets and Excel files**, read with `drive_read_file`: the tabs that were not read, with hidden
  tabs marked, and the tab's grid size against the range read (the first visible tab, columns A
  to Z, rows 1 to 1000), so columns past Z show up.
- **Docs and Word files**: how many tables, tables of contents, links, headers, footers, and
  footnotes were skipped, and the tabs that were not read.
- **Slides and PowerPoint files**: how many tables, groups, images, charts, and slides with speaker
  notes were skipped.

Every `coverage` field also says whether the answer was cut at the size limit, and carries
`complete`, which is true only when nothing was left out.

The content itself is not returned yet. A table's cells, a link's address, another tab, and
speaker notes still have to be read another way; this change makes the gap visible, so your agent
knows it is there.

The descriptions of `drive_read_file`, `docs_get`, `slides_get`, and `drive_search` now say what
each reads, what it leaves out, and what it refuses. A sheet read with `drive_read_file`, and a Doc
read in text mode, make one more Google call, for the tab list, sent beside the read. Slides reads
make none. See the [Drive docs](/docs/drive).
