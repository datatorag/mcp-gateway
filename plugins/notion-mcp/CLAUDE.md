# CLAUDE.md

## Project

Notion MCP plugin for the DataToRAG gateway (SCRUM-366). Exposes seven read
tools (six from stage 1, and the meeting notes list from SCRUM-501), twelve
write tools (stage 2), and `notion_attach_file` (SCRUM-501) via MCP over
HTTP. Design
and stages: `docs/architecture/2026-10-02-scrum-366-notion-connector-design.md` and
`docs/plans/2026-10-02-scrum-366-notion-connector.md`.

## Commands

- `pnpm run build`: compile TypeScript (src/ to server/)
- `pnpm run dev`: watch mode
- `pnpm run start`: run the compiled HTTP server
- `pnpm test`: `tsc` over the whole tree (tests included), then vitest

## Architecture

- `src/index.ts`: HTTP entry point, `/health`, `/mcp`, and the gateway's
  private `/internal/consume` (`src/internal/consume.ts`, SCRUM-501), which
  takes a file's bytes for `notion_attach_file` as the multipart handoff
  (`src/internal/handoff.ts`, the same module atlassian-mcp and gws-mcp carry). The gateway's
  plugin manager sets `PORT`; `X-User-Token` is read once per session
- `src/create-server.ts`: builds the MCP server. The dispatch hands each tool
  a client scoped to that tool's `readOnlyHint` (`client.forTool`)
- `src/notion-client.ts`: fetch to `https://api.notion.com`, `Notion-Version`
  pinned to `2026-03-11`, Bearer token from `X-User-Token`, refuses a call
  with no token. Throws `NotionApiError` (status, code). Rewrites
  `object_not_found` into the not-shared-or-missing words with how to share,
  and 401 into reconnect words naming `list_connected_accounts`
- `src/rate-limit-retry.ts`: gws-mcp's SCRUM-364 rule (429 or 529 only,
  three attempts, Retry-After as whole seconds or an HTTP date, 8 s budget),
  keyed on the TOOL being read-only, not on HTTP method, because
  `POST /v1/search` and `POST /v1/data_sources/{id}/query` are reads. A
  write is never retried; a write that got no answer at all is reported as
  possibly applied and not sent again
- `src/notion-id.ts`: an id or a Notion URL to the dashed id; `viewId` reads
  a view from a database URL's `?v=`
- `src/properties.ts`: one decoder per property type to a plain value;
  unknown types pass through by type name, never thrown
- `src/encode.ts`: the write side of `properties.ts`. One encoder per
  writable property type, plain value to Notion's envelope, checked against
  the data source schema (unknown name, wrong type, missing select or status
  option: refused in words, all problems in one message). Rich text chunked
  at 2,000 characters, arrays capped at 100. Also the schema maps for
  `notion_create_database` and `notion_update_data_source`, and
  `copyableValue` for the imitated duplicate
- `src/tools/notion.ts`: the six read schemas and `handleNotion()`;
  `src/tools/notion-write.ts` the twelve writes and `handleNotionWrite()`;
  `src/tools/notion-file.ts` `notion_attach_file`, whose bytes arrive only
  through `/internal/consume` (through `/mcp` it is refused in words);
  `src/tools/annotations.ts` the `READ` and `WRITE` presets (every write is
  `WRITE`: destructive, not read-only); `src/tools/response.ts` the shared
  response helpers
- `src/tools/notion-meetings.ts`: `notion_list_meeting_notes` (SCRUM-501).
  `POST /v1/blocks/meeting_notes/query` answers `meeting_notes` blocks with
  child ids for the summary, notes, and transcript; their text is read from
  each child's children, so the transcript is fetched only when asked. Only
  notes the connection can read (a private page must be shared with it), at
  most 50, no cursor. Action items are
  the summary's and notes' to-dos, and list items under an action-items
  heading; a real AI summary puts them as to-dos under "Action Items".
  A 400 other than the plan refusal is the connector's fault, not the
  caller's: it throws `MeetingQueryRefusedError`, a `ConnectorFaultError`,
  which `error-meta.ts` reports as `crash`, and its message carries the
  query's shape (properties, operators, value kinds; never the title
  text, and a title Notion echoes back is replaced by `[title]`). Refused
  before sending, as the caller's input: a day that does not exist, `until`
  before `since` (two exact dates), and a title over `MAX_TITLE_CHARS`
  (2,000, Notion's rich text limit). Every body the tool can send is held
  to Notion's reference in `notion-meetings-contract.test.ts`
  (SCRUM-519)
- `src/fixtures/`: test support, excluded from the build. The `.json` files
  are recorded responses (stage 0, 2026-10-21), scrubbed of names, emails,
  avatar and file URLs and the workspace name. The `.ts` files marked "shape
  from Notion's API reference, not recorded" are written from the reference
- `datatorag.json`: plugin manifest (env var names, never values). Notion's
  OAuth has no scopes; `scopes` is an empty list because the manifest type
  requires the field

## Key facts

- Notion answers `404 object_not_found` both for a page that does not exist
  and for one not shared with the connection (observed). The tools never
  claim which
- The rate limit is per connection per workspace, about 180 a minute;
  observed refusal: 429 `rate_limited`, `Retry-After: 16`. That wait is past
  the retry budget, so it comes back in words
- Search matches titles only
- Notion's API has no hard delete for pages: `notion_update_page` with
  `in_trash` is the delete and the restore. No native duplicate either:
  `notion_duplicate_page` reads and re-creates, and says what it did not carry
- Comments can be edited and deleted only by the connection that created
  them; Notion answers 404 for any other, and the tools word that
- A view query (`notion_query_data_source` with `view_id`) returns page ids
  only, cached by Notion for 15 minutes; its cursor carries the query id
- A data source PATCH has no `description` field in 2026-03-11, so
  `notion_update_data_source` does not offer one
- Every list tool returns `{results, has_more, next_cursor}` and takes
  `cursor`; descriptions describe and do not instruct, held by
  `src/tools/described-not-instructed.test.ts` for every tool
- Tests use a stubbed fetch and fixtures, never a live call. A live smoke
  test against a test workspace is still required before claiming a tool
  works end to end

## Where this lives

A workspace package (`@datatorag-mcp/notion-mcp`) of the datatorag-mcp
repository, at `plugins/notion-mcp`. Run its scripts from the repository
root: `pnpm --filter @datatorag-mcp/notion-mcp run build` and `... run test`.
There is one lockfile, at the root.

It is a service plugin of the gateway, not a standalone server: the gateway
starts it as `plugin-notion-mcp` (uid 903), sets `PORT`, and sends one
user's access token per session in `X-User-Token`. Its environment holds
`PATH`, `NODE_ENV` and `PORT` and nothing else.

The skills and workflow guidance are in the root `.claude/skills/`: start
with `codebase-map`, then `gws-mcp-dev` for plugin work. Keep only facts
about this plugin in this file.
