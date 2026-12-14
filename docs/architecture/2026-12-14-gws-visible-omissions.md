# Google read tools: make omissions and failures visible (step 1, first PR)

Status: built in this PR for items 1, 3, and 4. Items 2 and 5 are the next PR.

A Google read tool that cannot do what was asked, or that did only part of it, has to say so in its
answer. An answer that looks complete when it is not is worse than an error, because the agent
reasons from it. This note holds the rules and the design for the first three changes.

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

The error's kind is unchanged (`refused`), so its metering is unchanged.

## Next PR: items 2 and 5

- **Item 2, coverage.** Every read tool in scope says what it left out, in one `coverage` block of
  the same shape: tabs not returned, the grid read against the sheet's size, tables, links,
  headers, footers, images, and notes skipped, and whether the answer was cut.
- **Item 5, descriptions.** The descriptions of `drive_read_file`, `docs_get`, `slides_get`, and
  `drive_search` say what each reads, what it refuses, and what it names, once `coverage` exists.
  Those are registry row changes; this PR changes no description and no schema.
