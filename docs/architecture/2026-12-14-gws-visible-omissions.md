# Google read tools: make omissions and failures visible (step 1)

Status: built. Items 1, 3, and 4 in the first PR; items 2 and 5 in the second; the too-large ruling,
the failure reason, and the runner cases in the third.

A Google read tool that cannot do what was asked, or that did only part of it, has to say so in its
answer. An answer that looks complete when it is not is worse than an error, because the agent
reasons from it. This note holds the rules and the design for the five changes.

## The rules

- **A refusal is an error, never a success with an error inside it.** A tool that cannot serve the
  call answers with `isError` and a sentence that names what it could not do and the route that
  works.
- **A limit of the connector is not the caller's mistake.** When the tool refuses because of what it
  cannot read, not because of a bad argument, the call does not count against the user's plan. The
  plugin reports it as `crash` in `_meta["datatorag.com/error"]` (a `ConnectorFaultError`, the same
  rule notion-mcp uses for a query Notion refuses), and the gateway's `usage/classify.ts` records it
  as `server_error` and does not meter it. Classification reads that field, never the words.
- **An answer names the account it ran as when the account decides the answer.** The gateway
  resolves the account and chose the default; it tells the plugin, and the plugin repeats it.
- **An answer says when it was cut.** A result capped by a page size says that there is more, and
  what to do.
- **A read says what it left out.** What a read skipped, the tabs it did not read, and the grid
  past its range are counted in one `coverage` block of the same shape on every read tool, and
  `complete` is true only when nothing was left out.
- **A description says what the tool reads and what it leaves out**, in words that describe the
  tool rather than instruct its caller.
- **Advice must be something the tool can do.** An error that tells the caller to pass a parameter
  the tool does not take is not advice.

## Item 1: a file drive_read_file does not read is a tool error

`drive_read_file` reads Google Docs, Sheets, and Slides, the Office formats it converts, plain text,
and CSV. Anything else (a PDF, markdown or other text it does not take, a saved email, an image)
used to come back as a success whose `content` held `{ "error": ... }`, and so did an Office file
whose conversion failed.

Now each throws `UnreadableFileError` (`plugins/gws-mcp/src/tools/drive.ts`), which extends
`ConnectorFaultError` (`src/error-meta.ts`) and is reported as `crash`, so it is not metered. The
text still leads with "Unsupported file type: <type>", so a caller that matched the old words still
matches, then names the file and the route: `file_download_link` with
`{"type":"drive_file","file_id":"<id>"}` gives a link that downloads it as stored. A failed
conversion names the conversion, Google's message, and the same route. A failure of the path to
Google during a conversion keeps its own kind (transient, unreachable, too large). A folder or
another Google file has no stored content, so it is not offered a download that would fail: a
folder names `drive_search` with `'<id>' in parents`, and any other Google type names
`drive_get_file`.

## Item 3: drive_search names its account and says when it was cut

**Account.** The gateway sends the plugin the resolved account in request headers, beside the
token, through `pluginContextHeaders` (`apps/gateway/src/gateway/service-token.ts`), the way it
already hands PostHog its host and project:

- `X-DataToRAG-Account`: the address of the account row the token came from, percent-encoded.
- `X-DataToRAG-Other-Accounts`: sent only when the call named no `account`; the number of other
  Google accounts the user has connected, counted only then, and only when it is at least one.

The plugin reads both once per session in `index.ts` (`callContextFrom`, `src/call-context.ts`)
and adds `"account": "<address>"` to drive_search's answer. When the other-accounts header is
present it also adds `account_defaulted: true` and a sentence: no account was named, so this
searched the default; N other Google accounts are connected; pass account to search another.

The header cannot be set from a caller's arguments. On the gateway, the values come only from the
resolved account row and a count in the database; the caller's `account` argument is consumed by
token resolution and removed from the arguments before dispatch, and arguments travel in the
JSON-RPC body, never as headers. The token header is set after the context headers, so none can
replace it. In the plugin, the values are read only from the HTTP headers of the session, never
from tool arguments; no tool declares an `account` argument, so one is refused before anything
runs. The plugin is reached only by the gateway.

Only drive_search echoes the account in this step. The header is sent on every Google call, so
another tool can follow by adding its name to `ACCOUNT_ECHO_TOOLS`.

**Cut.** drive_search asks Drive for `nextPageToken`. When Drive returns one, the answer carries
`truncated: true`, `more_results: true`, and a sentence: narrow the query, or raise `page_size`
(at most 1000). `truncated` is always present. The token itself is not passed on, because there
is no `page_token` parameter yet. `page_size` is clamped to Drive's 1 to 1000. `files` stays the
first key of the answer.

## Item 4: the size limit gives advice the tool can follow

The transport's limit on one response (`MAX_RESPONSE_BYTES`, `readCapped` in
`plugins/gws-mcp/src/google-api/direct-transport.ts`) now throws `ResponseTooLargeError`, whose
message states the limit and nothing else. The CallTool catch in `create-server.ts` adds one line
from one table, `TOO_LARGE_ADVICE`:

| Tool | Advice |
|---|---|
| `slides_get` | `file_download_link` with a `drive_export` reference in format `txt` for the deck's text |
| `drive_read_file` | `file_download_link` with a `drive_file` reference, or `drive_export` for a Google file |
| `docs_get` | pass `start_index` and `end_index` to read it in parts |
| `gws_run` | ask for less: `fields`, a narrower range, or fewer results per page |
| any other tool | `file_download_link` to save the file. `gws_run` is listed only for some accounts, so no tool but `gws_run` itself names it |

A connector limit, not the caller's mistake (ruled 2026-12-14, in the third PR): `ResponseTooLargeError`
extends `ConnectorFaultError`, so `error-meta.ts` reports it as `crash` and the gateway does not meter it,
on every tool, `gws_run` included. Before that ruling it was reported as `refused` and metered.

## Failure reason (third PR)

The two connector limits carry a `reason` in `_meta["datatorag.com/error"]`, a code from a closed list
(`FAILURE_REASONS` in `plugins/gws-mcp/src/connector-fault.ts`): `unsupported_type` for
`UnreadableFileError` and `response_too_large` for `ResponseTooLargeError`. The gateway keeps it only when
it is in its own copy of the list (`failureReasonOf` in `usage/classify.ts`) and puts it on the PostHog
`tool_call` event as `failure_reason`, null otherwise. It never carries words from Google. There is no
`usage_events` column for it: an unmetered call writes no usage row.

## Item 2: every read says what it left out

One block, `coverage`, built in one place (`plugins/gws-mcp/src/tools/coverage.ts`,
`buildCoverage` and `coveredResponse`) so the tools cannot drift. It is added beside the answer's
own keys; nothing existing is renamed or removed. `drive_search` has no block: its cut is said by
`truncated` (item 3).

```json
"coverage": {
  "complete": false,
  "tabs": { "total": 3, "returned": 1, "not_returned": ["Second", "HiddenThird (hidden)"] },
  "grid": { "columns": 30, "rows": 5, "returned": "Wide!A1:Z1000" },
  "skipped": { "tables": 1, "links": 1, "headers": 0 },
  "truncated": false
}
```

- `complete` and `truncated` are always present. `tabs`, `grid`, and `skipped` appear only where
  they apply to the file, and `skipped` lists every kind that applies, zeros included.
- `complete` is false when any count is above zero, a tab or a cell lies beyond the read, a count
  could not be made, or the answer was cut.
- `grid` is the tab's grid size, not where its data ends. A column past the range read makes the
  read incomplete even when that column is empty; knowing whether it holds data needs a read past
  it, which this block does not make.
- A count is made from the response the read already has wherever it can be. Where it takes a
  call, the call goes out beside the read, asks for the fewest fields that answer it, and its
  failure does not fail the read: the block names what could not be counted in `unavailable`
  and is not complete.
- The block counts what was left out. Returning it is step 2 (`2026-12-16-gws-return-the-content.md`).

What each tool reports, and what it costs:

| Tool and file | Reports | Google calls per read |
|---|---|---|
| `drive_read_file`, Google Sheet | `tabs` (hidden ones marked), `grid` of the tab read | 2 before, 3 after: `spreadsheets.get` with `fields: sheets.properties(title,hidden,gridProperties)` |
| `drive_read_file`, .xlsx | the same, from the converted copy | 4 before, 5 after |
| `docs_get` text mode | `tabs`, `skipped`: tables, table_of_contents, links, headers, footers, footnotes | 1 before, 2 after: `documents.get` with a `fields` mask on tab properties only |
| `drive_read_file`, Google Doc / .docx | the same | 2 before, 3 after / 4 before, 5 after |
| `docs_get` index and full modes | no block | 1, unchanged |
| `slides_get` | `skipped`: tables, groups, images, charts, notes | 1, unchanged |
| `drive_read_file`, Slides / .pptx | the same | 2 / 4, unchanged |
| `drive_read_file`, plain text or CSV | `complete` and `truncated` only | 2, unchanged |

- **Sheets.** The read is unchanged: `A1:Z1000` with no tab name, which Google reads from the
  first visible tab. The tab read is the one the values answer names.
- **Docs.** `documents.get` without `includeTabsContent` returns the first tab, which is what
  text mode reads. The tab call sends `includeTabsContent: true` and a mask that names only
  `tabs(tabProperties(tabId,title),childTabs(...))`; the Docs API reference says a mask naming
  `tabs` is read as `includeTabsContent: true`, and leaving out `documentTab` leaves out every
  tab's body. Child tabs are counted and named. A link is a run whose `textStyle.link` is set;
  adjacent runs with one link count once, and the link's text is still returned. With
  `start_index` and `end_index`, only the body elements and links in the range are counted.
- **Slides.** `presentations.get` is sent with no fields mask, so each slide's notes page is
  already in the answer; a slide counts under `notes` when its speaker notes shape holds text,
  and that text is not returned. A group counts once, with what is inside it.
- **Truncated.** `jsonResponse`'s 900 KB cap (`capText` in `response.ts`) is where an answer is
  cut. A cut answer keeps the cut where it was and carries the block, marked `truncated: true`,
  in a second content part of its own.

## Item 5: descriptions match behavior

The descriptions of `drive_read_file`, `docs_get`, `slides_get`, and `drive_search` say what each
reads, what it leaves out and reports in `coverage`, and what it refuses with the route that works.
`drive_search` says its results are capped by `page_size` and that `truncated` says when they were
cut, which fields come back, and that `account` decides which Drive is searched and the answer
names it. They follow the plugin's rule that a description describes and does not instruct, and
are held to it by name in `src/tools/described-not-instructed.test.ts`.

A description is a registry row, so each changed tool is one md5-guarded `UPDATE` generated by
`pnpm registry:diff` after merge.
