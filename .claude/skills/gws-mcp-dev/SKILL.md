---
name: gws-mcp-dev
description: Use when developing a connector plugin under plugins/ (gws-mcp, atlassian-mcp, notion-mcp, brevo-mcp, slack-mcp, posthog-mcp): adding or changing tools. Where the plugins live now, tool-definition patterns, the client and auth model, build and test, the freeze window, and the ship tail back into the gateway.
---

# Plugin development (gws-mcp, atlassian-mcp, notion-mcp, brevo-mcp, slack-mcp, posthog-mcp)

The connector plugins live in this repository, at `plugins/gws-mcp`,
`plugins/atlassian-mcp`, `plugins/notion-mcp`, `plugins/brevo-mcp`,
`plugins/slack-mcp` and `plugins/posthog-mcp`, as workspace packages `@datatorag-mcp/<slug>`. The first
two were imported from their own repositories with their history (SCRUM-390);
`notion-mcp`, `brevo-mcp`, `slack-mcp` and `posthog-mcp` started here. Those repositories are frozen:
`main` is locked on both, and nothing new goes there.

Each plugin's `CLAUDE.md` (`plugins/<slug>/CLAUDE.md`) holds the facts about
that plugin and is the first thing to read. This skill holds what is common
to all of them and what crosses into the gateway.

**A connector is a service plugin of the gateway, not a standalone MCP
server.** The gateway starts it as a child process, gives it a port, and
hands it one user's access token per call in the `X-User-Token` header. A
plugin holds no app credentials and its environment is `PATH`, `NODE_ENV`
and `PORT` and nothing else (see `codebase-map`).

## Where things are, and the window we are in

| Thing | Now |
|---|---|
| Source | `plugins/<slug>/src`, compiled by `tsc` to `plugins/<slug>/server` (gitignored) |
| Build and test | `pnpm --filter @datatorag-mcp/<slug> run build` and `... run test` from the repo root. One root lockfile; a plugin has none of its own |
| Gate | `scripts/gate.sh`: a path under `plugins/<slug>/` runs that plugin's build and tests and the gateway's |
| Image | The gateway's `Dockerfile` compiles every plugin and ships them at `/app/plugins/<slug>`. There is no plugin image |
| What production runs | **The copies in the image**, since the cutover (the spec's step 10): the `Dockerfile` sets `DATATORAG_PLUGINS_DIR=/app/plugins` and the manager starts each plugin from there. A change under `plugins/` ships with the gateway image through the pipeline, and a rollback of the image is the rollback of the plugins. The plugins volume is no longer mounted (the close-out, step 12), so an image from before the cutover would start no plugin and is not a rollback target. The old repositories are archived; their READMEs name this one |
| Who a plugin runs as | In the image, its own non-root account `plugin-<slug>` (the `Dockerfile` creates one per plugin; the manager starts the child with that user and group). It can read and run its code and cannot write it, has no home directory, and cannot read the gateway's process or the other plugin's. So a plugin must not write beside its code or under a home directory: use the system temp directory, or nothing. On a laptop it runs as you |
| Tool files | When CI builds the gateway image it starts each plugin from it and keeps `tools-<slug>.json` (what the plugin SERVED: name, description, schema, read-only hint) beside the image's digest record. `scripts/image-plugin-tools.sh <image> <dir>` does the same locally |

A plugin change ships like any gateway change: a pull request, the gate, the
image, the pipeline. Nothing is pulled or compiled in the running container
any more. If the change alters a tool's description, schema or read-only
hint, the registry row changes too, by a file `pnpm registry:diff` writes
from the two commits' tool files and a person runs (`ops-debugging`).

The plan, its steps and what each one proves:
`docs/architecture/2026-10-06-scrum-390-plugins-into-the-gateway-repo.md`.

**Reading a file's history.** `git log -- plugins/gws-mcp/src/tools/gmail.ts`
shows only the import commit. The real history is
`git log --full-history -- src/tools/gmail.ts plugins/gws-mcp/src/tools/gmail.ts`.

## Anatomy (every plugin)

- `src/tools/*.ts`: one file per service, tool schemas plus a
  `handle<Service>()` dispatch. `src/tools/index.ts` aggregates them.
- `src/index.ts`: the HTTP entry point the gateway starts. It also serves
  the private file routes beside `/mcp` (`/internal/file-bytes` on
  `gws-mcp`, `/internal/consume` on `atlassian-mcp`).
- `datatorag.json`: the manifest (`name`, `description`, an `oauth` block of
  scopes and env var *names*, never values).
- Tests: vitest, beside the module, driven through a fake client. They
  cannot show a missing or reshaped upstream response; a live call is still
  the proof for anything that touches a provider's API.

**`gws-mcp` specifics.** Every call is a `fetch` built from the generated
method table in `src/google-api/`, with the user's token the gateway sends.
No process is started; the `gws` CLI, the desktop bundle and the stdio
entry point are gone (step 11 of the spec), and a test fails if a source
file imports `node:child_process`. A call with no token is refused.
`src/google-api/oracle.test.ts` holds the request builder equal to what the
CLI reported it would send, from a recording in `oracle.fixtures.json`, so
the tests download nothing. A method added to the method table has no
recorded request and fails there by name: the expected request is then
written from the API's Discovery document and reviewed as an expectation a
person wrote. There is no authentication tool: `gws_auth_setup` was removed
(SCRUM-412), and a 401 from Google names the gateway's
`list_connected_accounts` tool and the connections page instead.

**`atlassian-mcp` specifics.** Calls the Atlassian REST API directly through
`src/atlassian-client.ts`.

**`notion-mcp` specifics.** Calls Notion's REST API through
`src/notion-client.ts` with `Notion-Version: 2026-03-11` pinned, so a new
Notion version changes nothing until the header moves. Rate refusals
(429, Notion's 529) are retried only for tools marked read-only, never by
HTTP method, because search and data-source queries are POSTs. Notion
answers an unshared page and a missing one with the same 404
`object_not_found`; the client words both. 20 tools: seven reads
(`src/tools/notion.ts`, and the meeting notes list in
`src/tools/notion-meetings.ts`, SCRUM-501), twelve writes
(`src/tools/notion-write.ts`), and `notion_attach_file`,
every write annotated destructive and never retried. Content goes in as
Notion's markdown; property values go in and out as plain values
(`src/properties.ts` reads, `src/encode.ts` writes against the data
source schema). Deleting a page is `notion_update_page` with `in_trash`,
and a duplicate is a read plus a create. `notion_attach_file`
(`src/tools/notion-file.ts`, SCRUM-501) takes a file reference: the gateway
hands the bytes to the plugin's `/internal/consume` route (`src/internal/`,
the same handoff as atlassian-mcp and gws-mcp), which uploads them through
Notion's file upload API in one part (at most 20 MB, and the workspace's own
limit read from `users/me` first) and appends an image, PDF, or file block.
Its writes have rules in the
runner's send guard (see Conventions). It was born in this repository
(SCRUM-366), so it has no imported history.

**`slack-mcp` specifics** (SCRUM-454). Calls Slack's Web API through
`src/slack-client.ts` with the user's own token (user scopes, no bot
token): GET for reads, POST JSON for writes. Slack refuses with HTTP 200
and `ok: false`; the client throws `SlackApiError` with Slack's `error`
code. Ten tools: six reads (`src/tools/slack-read.ts`) and four writes
(`src/tools/slack-write.ts`). Every write but `slack_reactions_add` takes a
REQUIRED expected target (`expected_channel_name`, `expected_user_email`,
`src/tools/expected-target.ts`): the plugin resolves the channel or person
first and sends nothing unless it matches, because a post notifies people
and deleting it does not undo that. Reads retry rate refusals by the tool's
read-only hint (`src/rate-limit-retry.ts`); a write is never retried and a
write with no answer says it may have landed. Its service is restricted to
staff (`visibility: "restricted"` and `entitledTo: ["staff"]` on the registry
entry, see `gateway-dev`), so it has no
public docs page, no changelog entry and no public `/tools` page; its
Docker account is uid and gid 905 (904 is held for another plugin).

**`posthog-mcp` is superseded (SCRUM-511).** The gateway no longer starts
it or lists its tools: PostHog's own MCP server serves the connector (see
`codebase-map`, "Vendor pass-through"). The directory, its registry rows,
and its tests stay for one release, so the previous image is a complete
rollback; removing them, with the registry pair that deletes the rows, is
the follow-up. What follows describes the plugin as it was built.

**`posthog-mcp` specifics** (SCRUM-471). Ten tools, all reads, in ONE
project. It is handed more than the token: the gateway's
`pluginContextHeaders` (`service-token.ts`) adds `X-PostHog-Host` and
`X-PostHog-Project` (gws-mcp is handed the account, see Conventions), and `src/session-context.ts` refuses a session whose
host is not exactly one of the two regional hosts or whose project is not
digits, before any request. Every path is under `/api/projects/{project}/`
(`src/posthog-client.ts`), at most two requests at once, a 429 retried once
inside 8 seconds. Six tools post to `/query/` with a `name` naming the tool;
values reach HogQL as placeholders in `values`, never in the text. Every
range takes its end. Admin-only like Slack; uid and gid 906.

**Adding a plugin.** The directory `plugins/<slug>/` with its
`datatorag.json` is the plugin list. The gateway `Dockerfile` copies,
builds and ships every directory there, and `scripts/gate.sh` makes each
one a surface, so neither needs an edit. Two places still name it: a
`plugin-<slug>` account in the `Dockerfile` on the next free uid (the build
fails without it, and the manager would never start it), and its record in
`CONNECTOR_REGISTRY` (`apps/gateway/src/gateway/connectors/registry.ts`),
from which the service map and every other per-connector map derive;
`connectors/registry.test.ts` fails until the record and the directory
agree.
CI's tool-file step loops over `plugins/` and needs nothing. Its
`mcp_servers` row, without which the manager never starts it, comes from
the registry pair like its first tools (Ship tail), never by hand.

## Adding or changing a tool

1. **Define the schema** in the relevant `src/tools/<service>.ts` file, in
   that file's tool array. Follow the conventions below (verbose
   parameter-documenting descriptions, `annotations: { destructiveHint,
   readOnlyHint }` on every tool — `false`/`true` for read-only fetches,
   `true`/`false` for anything that sends/writes/deletes). Factor a shared
   param shape into one object spread across multiple schemas rather than
   repeating it (see `emailFields` in `gmail.ts`).
2. **Implement the handler** in the same file's `handle<Service>()`
   switch. Use `client.api(service, resource, method, { params, jsonBody,
   pageAll, dryRun })`. Return via the
   shared helpers in `response.ts`: `jsonResponse(data, style?)` (truncates
   at 900KB, MCP caps near 1MB; `"compact"` writes no indentation, opted into
   per answer, today by `docs_get` text mode, `slides_get`, and
   `drive_read_file`),
   `textResponse(text)`, `deleteResponse(name)`,
   `deleteDriveFile(client, fileId)` (Sheets/Docs/Slides deletes are Drive
   deletes underneath — route through this instead of duplicating the call).
3. **Register** — adding to a service file's exported tool array and
   `handle<Service>()` switch is enough; `src/tools/index.ts` picks it up
   automatically via `register()`, no separate wiring step.
4. **Build + verify locally**: `pnpm --filter @datatorag-mcp/<slug> run
   build`, confirm it's clean, run `... run test` (vitest; unit-test the
   handler with a fake client), then run a live smoke test against the
   real API for the tool you touched (read-only calls first) — unit tests
   cover wiring and error shaping, only a live call verifies actual API
   behavior. Note what you tested in the eventual commit/PR body.
5. **PR to this repository's main**, through the gate like any other change.

## Ship tail

A plugin change is a gateway change: one PR here, and after the cutover one
gateway deploy carries it. What goes with it:

1. **A surgical registry change**, by exactly the rows the PR changed: an
   existing tool that changed gets one `UPDATE` of its row, a new tool one
   `INSERT`, a removed tool one `DELETE`. Never a full re-discovery; the
   table does not resync itself (SCRUM-138). Generate the file, never write
   it by hand: `pnpm registry:diff <slug> --from <running gateway sha> --to
   <new gateway sha>` writes `forward.sql` and `rollback.sql` from the two
   commits' tool files in CI. `--only <tool>[,<tool>]` limits both files
   to the named changed rows (UPDATEs only; a name that is not a changed
   row is refused by name), for switching one tool's row back to an
   earlier build. Every statement is guarded by the md5 of the
   row as the running commit served it, both files are headed NOT RUN, and
   the command opens no database connection. The pair is committed under
   `registry/` and run on production by the `registry` workflow, approved
   in GitHub (SCRUM-423; `registry/README.md`), once its role and secret
   exist; until then a person runs the file. Both
   commits must have been built on main after tool files were kept. The
   order against the deploy is in the spec's section 5. Prove the result
   from `tools/list` through the gateway, not from the plugin's source.

   **A new plugin goes through the same command** (SCRUM-366). When
   `plugins/<slug>` does not exist at the running sha, the missing tool
   file is read as an empty set and the forward file also inserts the
   plugin's `mcp_servers` row, first, in the same transaction: name and
   manifest from `datatorag.json`, description from it or `package.json`,
   license from `package.json`, a source link into this repository (the
   call path needs it set), status `active`, and the lowest port from
   40000 that no row holds, chosen and checked by the statement. It raises
   if the slug has a row; the rollback deletes the tools and then that
   row, md5-guarded, and refuses while an env var or plugin connection
   row points at it. When the running image already carries the plugin,
   pass `--new-plugin` to force the same files; the insert's slug guard
   makes that safe. The registry role needs a grant change (drafted in
   `registry/roles/`, applied by HQ) before the workflow can run such a
   file, and a new plugin's order against the deploy is not a tool's:
   `registry/README.md` has both.
2. **Gateway docs + changelog + tool-count check**: if the change is
   user-visible, add a changelog entry, update the relevant
   `apps/gateway/content/docs/*.md` page, and recheck tool-count claims in
   copy. See `site-content`; the `content-marketer` agent drafts the prose.
3. **Playground write-gate classification**: a NEW tool fails closed in the
   playground until it is classified: add it to the snapshot in
   `apps/gateway/src/gateway/playground/tool-classification.test.ts` and,
   if it is a read, to `KNOWN_READ_TOOLS` in
   `apps/gateway/src/gateway/playground/tools.ts`, in the same commit.
   A read also gets its entry in `apps/gateway/src/gateway/text-sources.ts`,
   which says who can write the text it returns (`anyone`, `shared`, or
   `own`; the widest case, and the wider one in doubt). Its test fails until
   the entry is there.
4. **Sessions**: a gateway deploy restarts the gateway, which drops every
   live MCP session. Expected; clients re-initialize on their next call.

## Conventions

- Schema descriptions are verbose and parameter-documenting, not just a
  noun phrase. `gmail_read` is the model: its `text_only` param spells out
  exactly what the compact view contains and when to prefer it.
- Every tool declares its annotations; in `gws-mcp` through the presets in
  `src/tools/annotations.ts`, never hand-written booleans.
- A commit body explains why, and names what was smoke-tested live.
- **A description describes; it does not instruct** (SCRUM-419). What the
  tool does, what it takes, what it returns. No "always", "never", "must",
  "use this instead of", no capitals for emphasis: those address the
  reader's model rather than describe the tool, and a directory reviewer
  reads them as a tool steering its caller. In `gws-mcp`,
  `src/tools/described-not-instructed.test.ts` holds the rule for the tools
  listed in it by name. A new tool goes on that list; an older description
  is brought under the rule by adding its name and rewording it.
- **A failure says whose it was** (SCRUM-154). Every error a plugin
  answers carries `_meta["datatorag.com/error"]` from `src/error-meta.ts`,
  and the gateway meters on it. So a provider's HTTP refusal is thrown as the
  plugin's typed error with its status (`GwsApiError`, `AtlassianHttpError`,
  `NotionApiError`), never as a plain `Error` with the status in the words: a
  plain `Error` reads as the plugin refusing the request, which is metered.
  A provider refusal of a request the plugin itself built badly is the
  plugin's fault, not the caller's: notion-mcp throws a subclass of
  `ConnectorFaultError` (its `error-meta.ts`), reported as `crash` and so
  never metered (SCRUM-519). The classifier knows only that base class,
  never a tool's own error. gws-mcp has the same base class: a file
  `drive_read_file` does not read (a PDF, markdown or other text it does not
  take, a saved email, an image, an Office file whose conversion failed)
  throws `UnreadableFileError`, a tool error naming the type and the route
  that works, `file_download_link` with a `drive_file` reference, never a
  success with `{ error }` inside it (GWS step 1). A connector's limit is
  said as an error like any other; only a bad argument is metered as the
  caller's. A limit is a `ConnectorFaultError` (`src/connector-fault.ts`)
  built with a reason from the closed list `FAILURE_REASONS`
  (`unsupported_type`, `response_too_large`); `error-meta.ts` reports it as
  `crash` with that `reason`, the gateway does not meter it, and the reason
  reaches the `tool_call` event as `failure_reason`. A new reason goes in
  both lists, the plugin's and `FAILURE_REASONS` in the gateway's
  `usage/classify.ts`, and is never words from Google. A refusal that
  names the user's account as unable to serve the call at all is the other
  kind of code (SCRUM-536): `fault` on the `http` meta, beside Google's
  own `reason`, from the closed list `USER_FAULTS` in `error-meta.ts`
  (`no_mailbox`, set when `isNoMailbox` in `src/tools/no-mailbox.ts`
  matches). The gateway's `USER_FAULTS` holds the same list; it classifies
  such a call as an unmetered user error, the not-connected class, and puts
  the code on the event as `failure_reason`. A fault the gateway does not
  know is dropped, so a new one goes in both lists.
- **The plugin is told the account the gateway resolved** (GWS step 1).
  `pluginContextHeaders` sends gws-mcp `X-DataToRAG-Account` (the resolved
  row's address, percent-encoded) on every call, and
  `X-DataToRAG-Other-Accounts` (how many other Google accounts are
  connected) only when the call named no `account`. The plugin reads them
  once per session in `index.ts` (`callContextFrom`, `src/call-context.ts`),
  never from arguments, and `create-server.ts` adds `account`, and when it
  was the default chosen over others `account_defaulted` and a sentence, to
  the tools in `ACCOUNT_ECHO_TOOLS` (only `drive_search` so far).
- **A new answer shape is opt-in, and the old call is pinned** (Gmail
  parity). An existing tool keeps every parameter's name and meaning and
  every answer key's name and type; anything new is a parameter that asks
  for it (`paged`, `view`, `format`, `body_format`) or a key after the old
  ones. `gmail-old-shapes.test.ts` pins `gmail_search`, `gmail_list`,
  `gmail_read` and `gmail_read_thread` called the old way, the sentence
  `"No messages found."` included; a change that moves it is a break and
  goes to a person before it is built. The gateway's `hasRealCorrespondence`
  reads `gmail_list` as an array. A per-result read runs through
  `mapLimited` (`src/tools/map-limited.ts`), ten at a time, never an
  unbounded `Promise.all`. HTML turned into text keeping link targets is
  `stripHtmlKeepingLinks` in `response.ts`, beside `stripHtml`, which is not
  changed by it. The send and draft tools are pinned the same way, by the
  REQUEST: `gmail-send-old-shapes.test.ts` replays each old call and compares
  every Google request, raw MIME decoded (the boundary normalised), and the
  answer with `gmail-send-old-shapes.fixtures.json`, captured from main
  before the change; never regenerate it from a later commit. An answer key
  an old call gains is declared there by name (`ADDED`). A field a schema
  stops requiring because it became conditional (`to` and `subject` on a
  reply draft or a merge) is required by the handler in the gateway's old
  refusal words (`requireFields` in `gmail.ts`, `missingArgumentsText` and
  `ArgumentRefusal` in `src/tools/argument-refusal.ts`, answered without the
  `Error:` prefix), pinned against main's capture in
  `gmail-draft-refusals.fixtures.json`. An empty `page_token` is no page
  token. The small items are pinned the same way:
  `gmail-small-old-shapes.test.ts` replays old calls of
  `gmail_list_drafts`, the two spam tools and the two label tools against
  `gmail-small-old-shapes.fixtures.json`, and `message_id` leaving the spam
  tools' required list keeps its old refusal through
  `gmail-spam-refusals.fixtures.json`. A setting an existing object is not
  given is said, never applied silently: `gmail_create_label` returns an
  existing label unchanged with `settings_applied: false`. Gmail's label
  palette is `LABEL_COLORS` in `src/tools/label-colors.ts`, copied from the
  Discovery document, and `labelColor` checks the pair before any request.
- **A reply and a reply draft are one builder** (Gmail parity, sending).
  `gmail-reply.ts` owns who a reply goes to: `replyRecipients` works it out
  from the original, and `replyAddressing` applies a caller's `to` and `cc`
  (replacing) and `bcc` (adding); given recipients go through
  `givenRecipients`, which refuses an entry that does not read as one
  address, so what `expected_to` checks is what is sent. `gmail.ts`'s
  `addressReply`, `replyEnvelope`, and `replyBodiesFor` are shared by
  `gmail_reply` and `gmail_create_draft` with `reply_to_message_id`.
  `gmail_send`'s `thread_id` goes through `threadJoin`, which reads the
  thread's newest message; `gmail_update_draft`'s `merge` is `mergeDraft`,
  which carries stored files through the forward's original-parts path.
- **A cut is said, and size advice is followable** (GWS step 1).
  `drive_search` asks for `nextPageToken` and answers `truncated` (and
  `more_results` with a sentence when Drive had more). A response over
  `MAX_RESPONSE_BYTES` throws `ResponseTooLargeError`, whose message states
  the limit only; the CallTool catch adds one line from `TOO_LARGE_ADVICE`
  in `create-server.ts`, per tool, with a general line for any other. A
  tool whose way around the limit differs gets a row there. It is a
  `ConnectorFaultError` with the reason `response_too_large`, so it is not
  metered, on every tool, gws_run included (ruled 2026-12-14).
- **A read says what it left out** (GWS step 1, item 2). `drive_read_file`,
  `docs_get` in text mode and `slides_get` answer through `coveredResponse`
  (`src/tools/coverage.ts`), which adds one `coverage` block beside the
  answer's keys: `complete` and `truncated` always, and `tabs`
  (`total`, `returned`, `not_returned`, hidden tabs marked " (hidden)"),
  `grid` (the tab's grid size against the A1 range read, not where data
  ends) and `skipped` (counts per kind, zeros included) where they apply.
  The reader counts (`readDocument` in `src/readers/document.ts`,
  `readDeck` in `src/readers/deck.ts`, `readWorkbook` in
  `src/readers/workbook.ts`); the
  builder alone decides `complete`, and `truncated` comes from `capText` in
  `response.ts`, the same 900 KB cap `jsonResponse` uses (a cut answer
  carries the block in a second content part), or from a reader that
  stopped at a boundary at that cap (`cut`). A ranged read reports `range`
  and is not complete when it leaves part of the body out; a read stopped
  early carries `next`, the exact arguments of the call that continues it. A count that needs a call (a sheet's tab properties,
  a Doc's tab tree with a `fields` mask naming only `tabProperties` and
  `childTabs`) goes out beside the read and never fails it: its failure is
  `unavailable` and the block is not complete. A new read tool, or a read
  that starts leaving something out, answers through `coveredResponse`, and
  its description says what it leaves out (item 5; the four reads are on
  the described-not-instructed list).
- **One reader per type returns the content** (GWS step 2). A Doc, and a
  Word file through its converted copy, is read by `readDocument`
  (`src/readers/document.ts`), which `docs_get` text mode and
  `drive_read_file` both call, so the two return the same text (DR2 holds
  them equal). It walks the structured document, never Drive's markdown
  export: tables in place as `| a | b |` rows, a link as `text (url)`,
  footnote references as `[^n]`, headers, footers, and footnotes after the
  body under `=== Header ===` lines; a table of contents is still counted.
  `tab` reads a tab by title or id (one call with `includeTabsContent`),
  `"all"` returns `tabs: [{title, id, text}]`; the default read keeps its
  two calls. Budgets: a read of one tab is whole up to the 900 KB cap,
  where it stops at a paragraph or a whole row with `next`; only
  `tab: "all"` is held to `ANSWER_BUDGET` (100,000 characters, in
  `response.ts`), stopping at a tab, paragraph, or row. A default read is
  never cut by the budget, because a call that works today returns at
  least what it returned. The cap is measured against the answer's real
  envelope (the caller passes its answer `shape`), and when the fuller text
  does not fit but the old paragraph text does, every paragraph still comes
  in the first answer (`paragraphs_only_from`, then `next`), with
  `truncated` false: it is true only when an answer stops short of old
  paragraph text. `next` never equals the call's own arguments; a unit
  whose fuller text is over the cap alone comes back plain, named in
  `full_form_too_large`, and `next` moves past it. A table row
  belongs to the page where it starts and a link target to the page holding
  the link's end, so pages never repeat. On a ranged read `skipped` counts
  only inside the range, as before; outside goes in `range.outside`. Index
  and full modes do not use the reader.
  A deck, and a PowerPoint file through its converted copy, is read by
  `readDeck` (`src/readers/deck.ts`), which `slides_get` and
  `drive_read_file` both call with their answer's `shape`; the cap holds
  exactly what `capText` sees, the data as the tool writes it without the
  coverage block (attached outside the cap, as always), no reserve, so a
  deck that came back whole before still does. A slide keeps its old keys first and
  exactly (`objectId`, `placeholder_map`, `elements` holding only the text
  shapes, never a table or group, so an insertText walk over elements still
  works; `slides_create` uses the same `outlineSlide`), then `n`, `notes`,
  `images`, `tables` (`{objectId, position, table}`), and `groups`
  (`{objectId, position, group}`). The old form is origin/main's slide with
  no new key, so any deck origin/main returned whole (`drive_read_file` was
  compact there, `slides_get` pretty) keeps every slide's old content in
  its first answer. `start_slide` / `end_slide`
  read a range (coverage `slides`). It is whole up to the 900 KB cap, never
  held to the budget. A call made the old way (no range) puts the OLD content
  first: every slide's old form that fits, then each slide's new content in
  order, so a deck whose old answer fitted keeps every old element in its
  first answer; `next` is `{start_slide}`, and a slide named in
  `slides.outline_only` came without its new content and is returned again
  in full by the calls that continue from `next` (HQ ruled old content first
  over no repeats). A ranged call returns whole full slides, so ranged pages
  never repeat. `truncated` means old content was left out, nothing else. A
  slide whose full form passes the cap alone comes in old form under
  `full_form_too_large: {start_slide}` and `next` moves past it: no `next`
  equals the call's own arguments. `skipped` keeps its
  keys and meaning (found and not returned; images, charts, and the new
  videos count top-level elements, a group once), and what is left out
  inside a returned group goes under `*_in_groups`. Tests
  pin the old answer for a text-only deck and for one with tables and
  groups (elements byte for byte), captured from origin/main's code: with only the keys in its `ADDED_KEYS` list removed, today's
  answer equals it byte for byte, and no other key may appear.
  A workbook, and an Excel file through its converted copy, is read by
  `readWorkbook` (`src/readers/workbook.ts`), called by `drive_read_file`.
  No call reads another tab's cells (HQ ruling), so `tab_list` gives `used`
  (A1 to its last row and column with data) only for the tab read, and only
  when its whole grid was read. A call made the old way sends origin/main's
  two requests first, in parallel and in its order (`values.get` of A1:Z1000
  and the tab properties), so the old answer is always in hand at the old
  speed. A grid inside A1:Z1000 needs nothing more. Otherwise the rest is one
  bounded extra `values.get` (the grid's columns by as many rows as
  `FULLER_READ_CELLS` allows, never the whole tab) with its own timeout
  (`fullerRead.timeoutMs`, 8 s, through the transport's `timeoutMs` option)
  and no rate retry (`noRateRetry`); slow or failed, it is dropped with
  `rest_unread` and `next` `{tab, start_row: 1}`. An A1:Z1000 block past the
  cap answers exactly as origin/main did (coveredResponse cuts it into two
  parts) plus `next` in the coverage part. With the extra in hand, old rows
  (as origin/main returned them) all stay, rows go in full in order while
  the added characters fit `ANSWER_BUDGET`, rows of the old block that did
  not fit stay in old form under `rows.narrow`, and `next` (`{tab,
  start_row}`) returns them in full (old content first over no repeats, as
  for decks). On a call made the old way `grid.returned` is always
  origin/main's echo and `complete` keeps origin/main's meaning; the extra
  read's additions go in `also_returned` (absent when content equals
  origin/main's) and `whole_tab`. An unexpected answer to the extra read
  (`valueRangeOf` throws) drops it with `rest_unread`. `tab`,
  `start_row`, and `max_rows` read the named tab with one bounded
  `values.get` of the quoted tab (`'Tab1'`; an unquoted `Tab1` is a cell):
  the grid's columns, rows from `start_row`, the budget's rows
  (`RANGED_READ_CELLS` over the columns) or `max_rows`, plus a look-ahead (as
  many again, at least `LOOKAHEAD_ROWS`) to see what follows, the same
  timeout, a failure thrown as is (no fallback on an opt-in call); whole rows
  held to the budget, `next` carrying `max_rows`, ranged pages never
  repeating, no `rows.total` when the read stopped before the grid's end, and
  blank rows past the page named in `rows.blank` with `next` skipping to the
  first unread row, so an incomplete answer always has a `next`, with
  `data_end` naming `sheets_get_metadata` `include_used`; `rows.total` is the
  last row holding data (0 for an empty tab), absent when unknown; the opt-in
  reads time out at 8 s and the values read is not rate-retried (40 s worst
  case); a
  `start_row` past the grid is refused, past the data answers no rows. A row
  over the cap alone is `full_form_too_large: {start_row}`.
  `sheets_get_metadata` called the old way makes exactly its one old request;
  `include_used: true` opts in to `usedRanges`: one `values.batchGet` with
  every grid tab quoted, split by grid size (`GRID_CELLS_PER_CALL`) and query
  length (`RANGE_QUERY_PER_CALL`), a chart sheet not asked for; a tab gains
  `used`, a failed call adds `used_unavailable` and never fails the
  structure, the batches share `usedRead.budgetMs` (40 s, hard: each batch
  gets what is left as its timeout and no rate retry) and the tabs left
  unread are named in `used_not_read`, and an answer past the cap with `used`
  goes without it.
  `sheets_read` is unchanged. Tests run against a stand-in for the Sheets
  API (`readers/workbook.sheets-api.test-helper.ts`) that answers the old
  and the new read from one model, so origin/main's answers
  (`workbook.main-answers.fixture.json`, captured by running its code) and
  today's come from the same cells.
- **An Office file is not a Google file** (SCRUM-455). Which Office types
  convert to which Google type is one function, `googleTypeFor` in
  `src/tools/office-files.ts`. `drive-ops.ts` holds the two Drive steps
  around it: `getDriveFileMeta` (one `files.get` for the fields named) and
  `convertCopy` (read the type, pick the target, copy), used by
  `drive_copy_file`'s `convert` and `drive_read_file`'s temporary copy. A
  Google API 400 whose reason is FAILED_PRECONDITION is checked in the
  CallTool catch (`officeFileRefusal`), keyed on the request the transport
  attaches to `GwsApiError` (its `service` and path parameters), so gws_run
  is covered too; it never matches Google's words, and an ordinary 400
  costs no Drive call.
- **An id Google cannot find is answered in words** (SCRUM-493, SCRUM-495).
  One table and one handler, `notFoundAnswer` in `src/tools/not-found.ts`,
  called from the same CallTool catch and keyed on the failed request's
  `service`, `resource` and id path parameter, which `GwsApiError` carries.
  Every Google service the plugin calls has rows (Gmail messages, threads,
  drafts, attachments; Drive files; Docs; Sheets; Slides; Calendar events
  and calendars; Contacts; Tasks lists and tasks), so every tool and gws_run
  get one answer: the id and its kind, the account (one lookup only after a
  miss: Gmail's profile, the primary calendar's id, or Drive's `about`),
  why that usually happens, the tool that finds it again, then Google's code
  and reason. Tasks answers a missing id with a 400 whose reason is
  `invalid`; only its two exact messages ("Invalid task ID", "Invalid task
  list ID") count as a miss. Gmail answers a string that is not in its id
  format with a 400 "Invalid id value" (`invalidArgument`); that is worded
  too ("does not read X as a message id"), with no lookup, from the row's
  `source`. Two probes name the wrong kind of id from
  Google's own answer: a Gmail thread 404 asks whether the id is a message's,
  and a Docs, Sheets or Slides 404 asks Drive the file's type. A row is one
  entry in the table; the `_meta` error field is never changed.
- **A provider's refusal is worded by its own answer** (SCRUM-536). Three
  more cases in the same catch, each keyed on the failed request and the
  provider's code, never the words alone, with the provider's answer after
  ours and `_meta` unchanged. A Google account with no Gmail (Gmail's 400
  `failedPrecondition` "Mail service not enabled", `noMailboxAnswer` in
  `src/tools/no-mailbox.ts`) names the account from the gateway's
  `X-DataToRAG-Account` header and makes no call; its `_meta` adds the
  fault `no_mailbox`, which the gateway does not meter. A Docs batchUpdate field
  one level too high keeps Google's message and gains one line per field
  from `MISPLACED_FIELDS` in `src/tools/misplaced-field.ts`, a small map
  checked against the Docs Discovery document (the plugin has no request
  schema); a new entry is checked the same way, and a name with two
  possible places (`text` under replaceAllText) is left out. The
  "(Google: ...)" ending is `googleTail` (`src/tools/google-tail.ts`). In
  atlassian-mcp, `confluenceSearchRefusal`
  (`src/tools/confluence-search-refusal.ts`) words only the search's own
  refusals (the site lookup runs first, outside it). A 400 says the CQL
  query was rejected only when Atlassian's message is one of the recorded
  CQL complaints (`CQL_REJECTED`), and otherwise that the search was
  refused; the body's own message follows (never our request line), capped at
  500 characters. A 404 is read
  against the accessible-resources site list the client keeps
  (`confluenceAccess`): only when that list shows no Confluence scope on
  the site called and one on another site does the answer say this
  connection has no Confluence access there and name the other site; every
  other 404 gets the plain words. V1 CQL search is not deprecated
  (Atlassian's OpenAPI document, checked 2026-12-20) and v2 has none.
- **A raw call a named tool covers says so** (SCRUM-499). `NAMED_TOOL_FOR` in
  `src/tools/named-tool-hints.ts` maps a `service resource.method` to the named
  tool and the query parameters and body fields under which that tool returns
  what the raw call asked for. When a `gws_run` call fits an entry, the answer
  leads with one text part, "`<tool>` covers this call: ...", and the API's
  JSON follows unchanged. Anything outside the entry gets no line: a parameter
  the tool cannot take, `page_all`, a `fields` mask the tool does not honor
  (it is not neutral), a body field it lacks. A raw thread read is the one
  entry that describes instead: "gmail_read_thread reads this thread in one
  call: ...", naming what it leaves out. A raw draft read has no entry on
  purpose: a leading line would move the JSON out of the first part, which
  changes what an existing caller reads (and the runner's guard reads drafts
  through a raw `users.drafts.get`). The line is added once, in
  `create-server.ts` after the alias note (`withNamedToolLine`), never inside
  a handler. The matcher reads rules as own properties and never throws,
  because the Google call has already run. A new named tool that does a raw
  method's whole job gets an entry in the same change; the test fails on an
  entry whose tool is not registered or whose method is not in the method
  table. In the runner, `resultText`
  (`apps/gateway/src/gateway/tests/result-json.ts`) returns the payload
  without that line, and `namedToolHint` returns the line itself.
- **An alias is declared on the schema** (SCRUM-456). A name callers keep
  reaching for is a property carrying `"x-alias-of": "<canonical>"`
  (`query` on `sheets_find_rows`, `content` on `docs_write`, `body` on
  `gws_run`). `validateArgs` maps it before anything else is checked (a
  string for an array canonical becomes a one-value array), refuses both
  together, and returns what it applied; the CallTool handler attaches
  `aliased` to the answer once (`withAliased`). `required` keeps naming the
  canonical argument, and no handler sees the alias. The alias has to be in
  the schema because the gateway refuses arguments its registry row does
  not list (SCRUM-392), and the gateway's check reads the same
  `x-alias-of` (SCRUM-458): an alias satisfies its canonical's `required`
  there, which a new alias gets for free.
- **A field Google accepts silently is checked before the request**
  (SCRUM-531, `docs/architecture/2026-12-16-calendar-event-writes.md`).
  A made-up Drive attachment, a made-up Meet code, reminder minutes over
  the limit, attachments without `supportsAttachments`, and Meet on a
  patch without `conferenceDataVersion` are all stored or dropped by
  Calendar without a word, so `src/tools/calendar-event.ts` checks or
  sends each the way Google keeps it, and a refusal names the field and
  says "Nothing was sent." A changed old call is pinned by name in
  `calendar-compat.test.ts`.
- **An order or reach the API lacks is built, bounded, or refused, never
  faked** (SCRUM-531 PR 2). `calendar_list_events`' `startTimeDesc` reads
  the whole window in ascending pages up to a stated cap and refuses past
  it rather than answer part of it; `calendar_delete_event`'s
  `this_and_following` rewrites the series' one RRULE
  (`src/tools/calendar-series.ts`), only ever to shorten it, asks Google
  (`events.instances`) what remains before the cut, sends `If-Match` on the
  etag it read (`ifMatch`, the transport's one caller header), and refuses
  anything else. Both are opt-in, so the old call is unchanged and pinned.
- **Bytes do not travel through a tool response.** `gmail_get_attachment`
  returns a text attachment as text, up to a stated size, and for anything
  else a description with the size and the save-to-Drive route. A new tool
  that reads a file follows it: text when it is text, never base64.
- **A tool that moves mail gets a rule in the runner's guard, in the same
  change.** `apps/gateway/src/gateway/tests/send-guard.ts` knows tools by
  name. `gmail_trash` and `gmail_untrash` would have been callable on any
  message from a test case until they were added to it; they are now held
  to mail the run itself sent. The same holds past mail (SCRUM-428): a
  thread move needs every message in the thread to carry the run's stamp
  (spam on a thread too, `gmail_mark_spam` and `gmail_unmark_spam` with a
  `thread_id`, and a message id beside it is refused),
  a share goes only to a fixture account and with notify false, and an
  RSVP needs send_updates none. Calendar writes (SCRUM-531): the four
  notifying tools need send_updates none, an argument the guard has no
  rule for is refused (`CALENDAR_ARGUMENTS`, held equal to the plugin's
  schema by `send-guard.calendar.test.ts`, so a new calendar parameter
  needs its rule in the same change), every attendee field holds only the
  reader or the sender, an update or delete reaches only an event the run
  created (or an occurrence of one; a this_and_following delete only an
  occurrence, never the series id), attachments only the doc fixture, and
  reminders are popup only. Notion (SCRUM-366): a write reaches only the
  fixture page, data source and database and what the run created (known by
  the id each create answered with, not by title), every create is titled
  with the smoke prefix and run stamp, and a comment or page content may not
  mention a person. A new `notion_` write tool is refused until it has a rule. Slack (SCRUM-454): a write reaches only the
  fixture channel, by its configured id (a `#name` is refused), and an edit,
  reaction or reply only a message the run posted there (known by the ts its
  post answered with); a DM goes only to the `slack` role's own address;
  every message carries the label and no "@" or `<@`, `<!`, `<#`. A new
  `slack_` write tool is refused until it has a rule. Gmail (Gmail parity):
  every argument of a mail tool is on `GMAIL_ARGUMENTS` in the guard, held
  equal to the plugin's schema by a test, and an argument with no rule is
  refused, so a new recipient field on a Gmail tool needs its rule in the
  same change. A reply's `to`, `cc`, and `bcc`, a forward's recipients, a
  send's `thread_id` (only a thread whose every message carries the run's
  stamp), a reply draft (checked as a reply), and a merge (checked on the
  stored draft with the call's fields over it) each have one.

## Gotchas

- **`gws_run` is hidden from everyone but an allowlist (SCRUM-419).**
  The gateway lists and dispatches it only for the login emails in
  `GWS_RUN_ALLOWED_ACCOUNTS` (empty means nobody; values in SSM, never
  here); anyone else gets a fixed refusal naming the dedicated tool
  families, unmetered. The registry row stays. The public tool count and
  `/tools/gws-mcp` leave it out for everyone (`src/lib/public-tools.ts`),
  so a public count is one below the registry's row count. A smoke case
  that calls `gws_run` needs the admin who triggers the run on the list.
  The access rule is `apps/gateway/src/gateway/gws-run-access.ts`; a new
  read of the tools table for a public page goes through
  `public-tools.ts`, not a query of its own.
- **Dotted API paths in `gws_run`.** Resources nest under a parent —
  `users.messages`, `users.drafts`, `users.messages.attachments` — not
  bare names like `drafts`. Get this wrong and the call is refused as an
  unknown method before any request.
- **Repeated query params are arrays, never comma-joined strings.** An
  array of scalars goes out as a repeated query key
  (`ranges=A&ranges=B`), which is what `ranges`,
  `metadataHeaders`, `labelIds` and every other `repeated` parameter want.
  A comma-joined string (`metadataHeaders: "From,Subject"`) is one opaque
  value that matches nothing and errors nowhere (shipped once, fixed in
  `ab0ffef`). An array of objects or arrays is refused before the call by
  `assertCarriableParams` in `gws-client.ts`, because the element would
  go out as one stringified value and Google blames the caller's input.
  In `gws_run` a string that parses as a JSON array is taken as that array
  for a param the method table declares `repeated` for that method, and for
  no other param (SCRUM-298, the SCRUM-269 helper `unwrapJsonString`).
  Until SCRUM-178 the client refused EVERY array on a belief about the
  transport that was never measured; the recorded requests in
  `oracle.fixtures.json` pin what is sent, so a claim about the transport
  is checked against a recording, not remembered.
