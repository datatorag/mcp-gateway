---
title: "Reading a Google Slides deck now returns its tables, grouped text, speaker notes, slide numbers, and picture counts"
date: "2026-12-16"
tags: ["slides", "drive", "gws-mcp"]
connector: "google-workspace"
---

`slides_get` and `drive_read_file` on a Google Slides deck or a PowerPoint file now return more
of each slide by default. The change on December 14 made these reads count what they left out;
this one returns it.

**Tables, grouped text, and speaker notes come back.** Each slide has `tables`, each table as its
rows of cell text, in order, with an empty cell kept as `""`, and `groups`, each group with the
shapes inside it, so text in a group is no longer missed. Both carry each item's object ID and its
position on the slide. Each slide has `notes`, the text of its speaker notes. `elements` is
unchanged: it holds the same placeholder and text shapes as before and no table or group, so an
agent that sends text to each element's object ID with `slides_batch_update` works as it did.

**Each slide has its number and a picture count.** `n` is the slide's place in the deck, counting
from 1. `images` is how many pictures are on the slide. The pictures themselves, linked Sheets
charts, and videos are not returned, and `coverage` still counts them.

**A range of slides is read with `start_slide` and `end_slide`.** Both count from 1, and both ends
are included. A read without them returns the whole deck, as before.

**A deck over the size limit stops after a whole slide and says how to continue.** A read returns
the whole deck up to the size limit of about 900,000 characters. Past it, every slide's text comes
first, then the rest of each slide in order while it fits, and the answer stops after a whole
slide with `coverage.next`, the `start_slide` of the next call. A slide that came with its text
only is named in `coverage.slides.outline_only`, and the calls that continue from `coverage.next`
return it again in full. A slide too large to return in full even on its own comes with its text,
named in `coverage.full_form_too_large`, and the read moves on past it.
Nothing is cut without saying so.

**Two fixes to what a read said before.** A deck over the size limit used to come back cut
mid-answer, as JSON a caller could not parse; it now comes back as valid JSON that stops after a
whole slide, with `truncated` and `coverage.next`. And a deck with a video used to report
`complete: true` while leaving the video out; videos are now counted in `coverage`, so that read
reports `complete: false`.

**Answers are compact JSON.** The same keys and values, without the indentation, so an answer
takes less of your agent's context.

See the [Slides page](/docs/slides) and the [Drive page](/docs/drive).
