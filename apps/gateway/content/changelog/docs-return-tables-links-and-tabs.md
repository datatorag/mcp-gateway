---
title: "Reading a Google Doc now returns its tables, links, headers, footers, footnotes, and other tabs"
date: "2026-12-16"
tags: ["docs", "drive", "gws-mcp"]
connector: "google-workspace"
---

`docs_get` and `drive_read_file` on a Google Doc or a Word file now return more of the document by
default. The change on December 14 made these reads count what they left out; this one returns it.

**Tables, links, headers, footers, and footnotes come back in the text.** Each table is in place
as rows, written `| a | b |`, with empty cells kept. A link's address sits beside its words, as
`the pricing page (https://example.com/pricing)`. Headers, footers, and footnotes follow the body
under marked lines such as `=== Header ===`, and a footnote's reference shows in the body as
`[^1]`. `text` is still a string, and every key the answer had before is still there.

**Other tabs are read with `tab`.** A read still returns the top tab. `tab` names another one by
its title or id, and `tab: "all"` returns every tab, each with its title, id, and text.

**A long answer stops at a boundary and says how to continue.** A read of one tab returns the
whole tab, up to the size limit of about 900,000 characters. `tab: "all"` returns up to 100,000
characters. When a read stops early it ends at a paragraph or a whole table row, never inside a
row, and `coverage.next` holds the exact arguments for the next call. Nothing is cut without
saying so.

**Two fixes to what a read said before.** A document over the size limit used to come back cut
mid-answer, as JSON a caller could not parse; it now comes back as valid JSON that stops at a
paragraph, with `truncated` and `coverage.next`. And a read of part of a tab, with `start_index`
or `end_index`, used to report `complete: true` while leaving the rest out; it now reports
`complete: false` and counts what lies outside the range.

**Answers are compact JSON.** The same keys and values, without the indentation, so an answer
takes less of your agent's context.

See the [Google Docs page](/docs/docs) and the [Drive page](/docs/drive).
