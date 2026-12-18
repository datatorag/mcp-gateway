# Google read tools: return the content they leave out (step 2)

Status: Docs, Slides, and Workbooks built (the three changes).

Step 1 (`2026-12-14-gws-visible-omissions.md`) made every Google read say what it left out.
Step 2 returns it. This note holds the rules; the code holds the detail.

## The rules

- **Existing callers break on nothing.** Every parameter keeps its name and meaning, every answer
  key keeps its name and type, and a call that works today returns at least what it returns
  today. New behavior is additive or opt-in.
- **The fuller content of what is read today comes by default.** A read returns more of the same
  thing, in the same keys: `text` stays a string. Reading more than that (another tab, every tab)
  is a parameter.
- **Never a silent cut.** When an answer stops before the end, it stops at a boundary of the
  content (a tab, a paragraph, a whole table row, never inside a row), `coverage.complete` is
  false, and `coverage.next` holds the exact arguments of the call that continues it. The
  continuation starts where the answer stopped, with no overlap and no gap.
- **The answer budget is 100,000 characters** (`ANSWER_BUDGET`). It holds the reads that are new
  and opt-in. A read that returned the whole of something before keeps returning all of it, up to
  the 900 KB answer cap; there it stops at a boundary with `next` and says `truncated`. The
  900 KB cut of a whole answer stays the last resort, reported as before.
- **What fit before still comes back in the first answer.** The cap is measured against the real
  envelope of the answer (everything but the content), never a larger reserve. When the fuller
  content does not fit but what the read returned before does, the first answer carries all of
  the old content, as much added content as fits, and `next` for the rest.
- **Pages repeat nothing.** Each piece of content belongs to one page: a table row to the page
  where it starts, a link's target to the page that holds the link's end. Pages joined by
  `nextStartIndex` or `next` equal the one-page text.
- **Counts keep their meaning.** An existing coverage key counts what it counted before; a new
  count goes under a new key.
- **`truncated` keeps its meaning.** It is true only when an answer stops short of content the
  read returned before. An answer that carries all of that and leaves only added content out
  says so with `complete`, `paragraphs_only_from`, and `next`.
- **`next` always moves.** It never equals the arguments of the call it answers. A part whose
  fuller form is over the cap on its own comes back in its old form and is named in
  `full_form_too_large` (`{start_index, end_index}` for a document, `{start_slide}` for a deck).
- **The envelope is the answer's own.** The cap is measured against the fields the answer really
  carries, including a ranged read's `nextStartIndex` and `clipped` when it stops early.
- **Compact JSON.** These answers are written with no indentation: the same keys and types, and
  no different to a caller that parses them. It is opted into per answer (`toJson`,
  `jsonResponse(data, "compact")`, `coveredResponse(..., "compact")`), so a tool that does not ask
  is unchanged.
- **One reader per type**, returning content and coverage from the same pass, called by the
  dedicated tool and by `drive_read_file`, so the two cannot drift.
- **`complete` is true only when nothing was left out**, and coverage keeps counting what is left
  out when the caller asked for part (a range, a tab) or the budget stopped the read.

## Docs (the first change)

The reader is `plugins/gws-mcp/src/readers/document.ts`, called by `docs_get` in text mode and
by `drive_read_file` on a Doc or a Word file. It extends the walk of the structured document; it
does not use Drive's markdown export, which joins every tab with no boundary, cannot read one
tab, and has no character positions for `start_index` to share.

- **Text.** Each table in place as rows, `| a | b |`, with empty cells kept. A link's target
  beside its text, `text (url)`; an internal link as `(#heading=...)`, `(#bookmark=...)`, or
  `(#tab=...)`. A footnote reference as `[^n]`. After the body, the headers, footers, and
  footnotes, each under a marked line (`=== Header ===`, `=== Footer ===`,
  `=== Footnotes ===`). A table of contents is still left out and counted.
- **Tabs.** The top tab by default, with the tab tree read beside it so coverage names the
  others. `tab` names another by title or tab id; `tab: "all"` returns
  `tabs: [{title, id, text}]`. `start_index` and `end_index` are positions within one tab.
- **How much.** A read of one tab (the default, a named tab, or a range) returns all of it up to
  the 900 KB cap. `tab: "all"` is held to the answer budget.
- **Coverage.** `next` is `{"tab": "<id>", "start_index": N}`; the headers, footers, and footnotes
  come with the read that reaches the end of the body. A ranged read reports `range` and is not
  complete when it leaves part of the body out; `skipped` counts what was left out inside the
  range, as before, and `range.outside` what lies outside it. A one-tab read at the cap that keeps
  every paragraph reports `paragraphs_only_from`, where only paragraph text follows, and `next`
  from there; when even the first unit's fuller text does not fit, `next` also carries the
  `end_index` of that one unit, so a continuation never asks for the same thing twice.
- **Unchanged.** Modes `index` and `full`, which do not take `tab`.

`drive_read_file` takes `tab` and `start_index` for a Doc or Word file, so the `next` it gives is
a call it can make; for any other type of file they are refused.

## Slides (the second change)

The reader is `plugins/gws-mcp/src/readers/deck.ts`, called by `slides_get` and by
`drive_read_file` on a Slides or PowerPoint file. It reads `presentations.get` with no fields
mask, as before, so the notes page comes with it; the layouts and masters in the raw answer
(hundreds of thousands of characters on a new deck) are trimmed, never passed on. It does not
use the deck's txt export, which flattens a table to one cell per line.

- **A slide.** The keys it had, exactly as before and first: `objectId`, `placeholder_map`, and
  `elements`, the placeholder and text shapes and nothing else, so a caller sending insertText
  to each element's id never reaches a table. Then the new keys: `n` (1-based), `notes` (the
  speaker notes shape's text, `""` when none), `images` (pictures on the slide, inside groups
  too), `tables` (each `{objectId, position, table: [[cell text]]}`, rows in order, an empty cell
  as `""`), and `groups` (each `{objectId, position, group: [children]}`, the children written as
  elements are, so text inside groups comes back). `position` is the item's place among the
  slide's page elements, counting from 1. `slides_create` builds its answer from the same outline
  function.
- **How much.** A read returns its whole range (the deck by default) up to the 900 KB cap; the
  answer budget does not apply, because a slide read always returned the whole deck.
  `start_slide` and `end_slide` (1-based, inclusive) read a range.
- **Old content first.** Under the cap, as many slides as fit go in their old form (origin/main's
  slide exactly, with no new key, measured compact as the tool writes it; origin/main wrote
  `drive_read_file` compact and `slides_get` pretty, so any deck it returned whole fits), then the new content of each, slide by slide in order, while the answer still fits.
  A deck whose old answer fitted therefore returns every old element in its first answer. That
  holds for a call made the old way (no `start_slide` or `end_slide`); a ranged call, as `next`
  makes, returns whole slides in full while they fit. The cap holds exactly what the size check sees,
  as the document reader does: the data as the tool writes it (the caller passes its answer's
  shape), without the coverage block, which is attached outside the cap as it always was. At a
  stop only the slides in the data change; `next` and the other stop keys live in coverage. So a
  deck that came back whole before still does. `next` is `{"start_slide": N}` (with the caller's
  `end_slide`) at the first slide not returned in full. Old content first wins over no repeats: a
  slide named in `slides.outline_only` came with its old keys only, and the calls that continue
  from `next` return it again in full; ranged pages never repeat a slide. `truncated` is true only
  when old content of a slide is left out. A slide whose full form passes the cap on its own
  comes in old form, named in `full_form_too_large: {"start_slide": N}`, and `next` moves past
  it, so no `next` equals the arguments of the call it answers.
- **Coverage.** `skipped` keeps its keys and their meaning, what was found and not returned:
  tables, groups, and notes now count 0 for a slide returned in full; `images` and `charts` still
  count top-level elements, a group counted once with what is inside it, and so does the new
  `videos`. What is left out inside a group that is returned is counted under
  `images_in_groups`, `charts_in_groups`, and `videos_in_groups`, so one answer never mixes
  meanings. A deck with a video used to say `complete: true` while
  leaving it out; it now says false, a fix to what the read said. `slides` (`{total, start_slide, end_slide}`) appears
  when the read is a range or stopped early, and `complete` is false when it leaves slides out.

`drive_read_file` takes `start_slide` and `end_slide` for a Slides or PowerPoint file, so the
`next` it gives is a call it can make; for any other type of file they are refused.

## Workbooks (the third change)

The reader is `plugins/gws-mcp/src/readers/workbook.ts`, called by `drive_read_file` on a Google
Sheet or an Excel file. `sheets_get_metadata` reports its used ranges when asked.
`sheets_read` is unchanged.

- **Only the tab returned is read.** No other tab's cells are asked for: reading every tab would
  turn a cheap call into one that reads hundreds of thousands of cells, slower for every caller
  and, on a large workbook, at risk of the timeout or the 10 MB limit where the old call
  succeeded. Tab names in a range are quoted (`'Tab1'`, a quote inside a name doubled), because an
  unquoted `Tab1` is read as a cell. Values come back trimmed to where the data ends, so a used
  range is known with no extra call.
- **A call made the old way keeps the old call's requests and speed.** It sends the old call's two
  requests first, in parallel as before: `values.get` of A1:Z1000 and the tab properties, so the
  old answer is in hand at the old speed. A grid inside A1:Z1000 needs nothing more. Otherwise the
  rest of the tab is a bounded extra: one `values.get` of A1 to the grid's last column and as many
  rows as 26,000 cells plus the budget at three characters a cell allows, never the whole tab,
  with its own 8 second timeout and no retry on a rate refusal. When it is slow or fails, it is
  dropped: the answer is the old one, with `rest_unread` saying why and `next` (`{tab,
  start_row: 1}`) for the rest. An A1:Z1000 block past the cap answers exactly as before (the
  JSON cut at the cap, coverage in a second part), with `next` added to that coverage so the
  columns past Z can still be reached.
- **What a read returns.** `content` stays rows of cell values, now with every row and column of
  the tab that holds data, each row as wide as the widest. Coverage keeps `tabs` and `grid` with
  their meaning. On a call made the old way, `grid.returned` is always the old read's echo
  (A1:Z1000) and `complete` keeps the old meaning with it; what the extra read adds or proves goes
  in new keys: `also_returned` (the range content holds past the old answer, absent when content
  equals it) and `whole_tab` (every cell of the tab is in content). On a call with the new
  arguments, `grid.returned` is the range content holds. Coverage
  adds `tab_list` (every tab: title, hidden, grid rows and columns, and `used` only where it
  was read, the tab returned), `rows` (the rows the
  answer holds, with their A1 address, when it is not the whole tab), and `next`. The tab list is
  in coverage, outside the size cap, so it never pushes old content out of an answer.
- **Old content first.** A call made the old way (no `tab`, `start_row`, or `max_rows`) returns,
  in its first answer, the leftmost visible tab's A1:Z1000 exactly as the read returned it
  before, measured compact as the tool writes it, up to the 900 KB cap. The rest of the tab is
  new content, held to the answer budget: rows go in full, in order, while the added characters
  fit, and a row inside the old block that did not fit comes in its old form (columns A to Z),
  named in `coverage.rows.narrow`. `next` (`{tab, start_row}`) is at the first row not given in
  full. As with Slides, old content first wins over no repeats: the call from `next` returns the
  narrow rows again in full; ranged pages never repeat a row.
- **A range.** `tab` names a tab by its title (a hidden one included), `start_row` and `max_rows`
  read whole rows. Such a call is new and opt-in, so its whole content is held to the budget;
  `next` carries `max_rows` on. It reads a bounded range too, never the whole tab: the grid's
  columns, rows from `start_row`, as many as the budget could carry at three characters a cell
  (or `max_rows`, whichever is fewer), then rows to see whether more follow (as many again, at
  least 100, never more than the budget's rows, so a blank row inside the data does not end the
  pages), with the same 8 second timeout. A read that fails or times out is the answer, in the
  transport's own words: an opt-in call has no old answer to fall back to, and the error keeps its
  kind, so a timeout stays a failure that is not counted against the caller. An answer that is not
  complete always carries a `next` that moves forward: when nothing past the page holds data but the
  read stopped before the grid's end, the rows to the read's end are blank, named in `rows.blank`,
  and `next` skips to the first row not read, so following `next` to the end reaches every cell.
  That page's `data_end` names `sheets_get_metadata` with `include_used`, which reports where each
  tab's data ends. `rows.total` is the last row holding data (0 for an empty tab), and is left out
  when the read does not know it (it stopped before the grid's end, or started past row 1 and found
  nothing). An
  opt-in call's worst case stays under the gateway's 60 seconds: the tab properties with an 8 second
  timeout and the usual rate retries (32 seconds), then one values read of 8 seconds that is not
  retried on a rate refusal (40 seconds in all). Any answer from the extra read on a call made the
  old way that is not a value range drops it with `rest_unread`. `tab: "all"` is a Doc's and is refused for a workbook unless a tab
  has that title.
- **Stops.** `truncated` is true only when the old block itself passes the cap. A `start_row`
  past the tab's grid is refused; one inside the grid but past the data answers no rows and no
  `next`, so a `next` given before the end of the data was known still works. A row whose full
  form passes the cap on its own is named in `full_form_too_large: {start_row}`, and `next` moves
  past it.
- **When the old call's own requests fail**, the answer is what the old call gave: a failed
  values read fails the call, and a failed tab properties call answers the values with the tab
  list not counted. A call with the new arguments gets any failure.
- **`sheets_get_metadata`.** Called the old way, it makes exactly the one request it made before
  and gives the same answer: no cell is read. `include_used: true` opts in: one `values.batchGet`
  with every grid tab quoted (a chart sheet is not asked for), split when the grids pass 250,000
  cells in all or the names pass 6,000 characters of query, and each tab gains `used` (`null` for
  a grid tab with no data, absent for a chart sheet). The values are read and dropped; no cell is
  in the answer. A failed call leaves its tabs without `used` and adds `used_unavailable`; it
  never fails the structure. The batches share a hard overall budget of 40 seconds, each with what
  is left as its timeout and no retry on a rate refusal; the tabs not read by then have no `used` and are named in `used_not_read`.
  An answer that would pass the size cap with `used` goes as before.

`drive_read_file` takes `tab`, `start_row`, and `max_rows` for a Sheet or Excel file, so the
`next` it gives is a call it can make; `start_row` and `max_rows` are refused for any other type
of file.
