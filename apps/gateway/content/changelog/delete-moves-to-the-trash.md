---
title: "Deleting a document, spreadsheet, or presentation now moves it to the Trash"
date: "2026-12-23"
tags: ["docs", "sheets", "slides", "drive", "gws-mcp"]
connector: "google-workspace"
---

Deleting a document, spreadsheet, or presentation through DataToRAG used to remove it for good.
`docs_delete`, `sheets_delete`, and `slides_delete` now move the file to the Trash in Google Drive
instead, where its owner can restore it for 30 days before Drive deletes it for good. A file in the
Trash keeps its sharing: people it is shared with can still open it until it is deleted for good.
Nothing else about the three tools changes: the same names, the same arguments, and one line back
that now says the file was moved to the Trash.
