---
title: "Docs"
searchTitle: "Google Docs MCP Server: Read and Edit Docs | DataToRAG"
description: "Let your agent read, create, and edit Google Docs, including documents that already exist, through the DataToRAG MCP server for Google Workspace."
order: 4
section: "connectors"
connector: "google-workspace"
faqs:
  - q: Can DataToRAG edit a Google Doc that already exists?
    a: >-
      Yes. The Docs tools insert text at the start of an existing document and
      apply batch updates to it, which is how text is replaced or placed
      anywhere else, alongside creating new documents and deleting
      them.
  - q: What is the Docs batch update for?
    a: >-
      Applying several changes in one request. The Google Docs batch update tool
      can insert text, add formatting and replace content in a single call rather
      than one call per change.
  - q: Does reading a Google Doc include its images?
    a: >-
      It includes inline image metadata. The Docs read tool returns a
      document's text with each inline image marked, along with metadata for
      those images, not the image files themselves. Tables come back in place
      as rows, links with their addresses, and headers, footers, and footnotes
      in marked sections after the body.
  - q: Why does deleting a doc need Drive access?
    a: >-
      Because deleting a file is a Drive operation. The Google Docs tools use
      the Google Docs scope for creating, reading and writing documents, plus
      the Google Drive scope specifically for deleting them.
---

DataToRAG is an MCP server whose Google Docs tools let an agent read and write documents: creating documents, inserting content, and applying batch formatting updates.

## Google Docs tools

| Tool | Description |
|------|-------------|
| `docs_get` | Read a Google Doc. `mode: "text"` (the default) returns the text of one tab: each table in place as rows (`\| a \| b \|`, empty cells kept), each link's address beside its words (`the pricing page (https://...)`), inline images marked, and the headers, footers, and footnotes in marked sections after the body. `tab` reads another tab by its title or id, and `tab: "all"` returns every tab. `"index"` returns the top tab's paragraphs with the character positions `docs_batch_update` takes; `"full"` returns the raw API response. Text mode adds a `coverage` field that counts what it left out (other tabs, a table of contents, and anything outside a range) and says whether the answer was cut at the size limit. `start_index` and `end_index` read part of a tab, and the answer says where the next part starts |
| `docs_create` | Create a new, empty Google Doc with a title. Add content with `docs_write` or `docs_batch_update` |
| `docs_write` | Insert text at the beginning of a document. It does not replace what is there; to replace or to insert elsewhere, use `docs_batch_update` |
| `docs_batch_update` | Apply multiple updates in a single request (insert text, add formatting, replace content) |
| `docs_delete` | Move a Google Doc to the Trash, where its owner can restore it for 30 days before Drive deletes it for good. People the document is shared with can still open it until it is deleted for good. The ID is not checked to be a document's: any Drive file or folder it names goes to the Trash the same way, a folder with what is inside it |

## Reading a Google Doc in text mode

A text read returns the whole tab by default, up to the answer's size limit of
about 900,000 characters. For example, a short doc with a heading, a linked
phrase, a footnote, and a two-row table reads as:

```
Budget heading
See the pricing page (https://example.com/pricing)[^1] for details.
| Budget | 42000 |
| Deadline |  |

=== Header ===
Quarterly plan
=== Footnotes ===
[^1]: Prices as of December.
```

The answer is compact JSON: the same keys as before (`documentId`, `title`,
`text`, `coverage`), with no indentation.

**Tabs.** With no `tab`, the top tab is read and `coverage.tabs` names the
others. `tab` takes a tab's title or its id. `tab: "all"` returns `tabs`, a
list of `{title, id, text}`, up to 100,000 characters.

**Long reads.** When a read stops before the end (`tab: "all"` at 100,000
characters, or one tab at the size limit), it stops at a paragraph or a whole
table row, never inside a row. `coverage.complete` is false and
`coverage.next` holds the exact arguments for the next call, for example
`{"tab": "t.0", "start_index": 48211}`. Pass them to `docs_get` and the next
part starts where the last one stopped. A table row, and a link's address,
comes in exactly one part, so the parts joined repeat nothing.

A document whose paragraphs fit under the size limit returns every paragraph
in its first answer, as it always has. If the tables and link addresses
do not all fit beside them, the answer carries the paragraphs in full, as much
of the rest as fits, `coverage.paragraphs_only_from` (where only paragraph text
follows), and `coverage.next` to read the rest from there. Such an answer has
`coverage.truncated: false`, since nothing the read returned before is missing;
`truncated` is true only when an answer stops short of paragraph text. A part
whose fuller text is over the size limit by itself (a link with an enormous
address, say) comes back as its plain text, named in
`coverage.full_form_too_large`, and `coverage.next` moves past it.

On a ranged read with no `coverage.next`, `nextStartIndex` is where the
following part starts.

A read of part of a tab (`start_index`, `end_index`) counts what it left out
inside the range in `coverage.skipped`, and what lies outside the range in
`coverage.range.outside`.

## Scopes the Google Docs tools need

- `https://www.googleapis.com/auth/documents`
- `https://www.googleapis.com/auth/drive` (for delete, which is a Drive operation)

## Using Google Docs on more than one account

Every tool on this page takes an optional `account` argument: the email address
of the connected Google account to act on. Omit it and the default account is
used. Connect a personal and a work account and your agent can read from
one and write to the other in the same turn, without you switching profiles.

## Example prompts for Google Docs

- "Read the product spec doc and list all the open questions"
- "Create a new doc called 'Weekly Standup Notes' and write today's agenda"
- "Summarize the meeting notes from last Tuesday's doc and append action items at the bottom"
- "Find the onboarding doc in Drive and update the section on tooling setup"
