---
title: "Long and heavily formatted Google Docs can be read"
date: "2026-12-23"
tags: ["docs", "drive", "tools"]
connector: "google-workspace"
---

A long Google Doc could fail to read with "the response is larger than 10485760 bytes", even when its text was short enough to return. Google was sending the formatting of every word along with the text, and the formatting is what passed the limit.

`docs_get` in text mode, and `drive_read_file` on a Google Doc or Word file, now ask Google to leave most of that formatting out. They still return the text, links, tables, headers, footers, footnotes, and image markers. The answer for a document that could already be read is the same as before.

`docs_get` with `mode: "index"` or `mode: "full"` still asks for the whole document, so the limit still applies there.
