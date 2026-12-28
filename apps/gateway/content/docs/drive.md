---
title: "Drive"
searchTitle: "Google Drive MCP Server: Search and Read Files | DataToRAG"
description: "Google Drive tools in the DataToRAG MCP server: search and read files, upload, copy, move, rename, trash, and share them, and create folders."
order: 3
section: "connectors"
connector: "google-workspace"
faqs:
  - q: Can DataToRAG read a PDF from Drive?
    a: >-
      Not directly. The Drive read tool answers a PDF with an Unsupported file
      type error. To read one, copy it with the Drive copy tool and a target type
      of Google Doc: Drive recognizes the text, and the copy reads like any other
      Doc. The original PDF is left as it was.
  - q: Which file types can the Drive reader handle?
    a: >-
      Three kinds. Google Docs, Sheets and Slides come back as extracted text,
      using the same extraction the dedicated tools use; .docx, .xlsx and .pptx,
      and the older .doc, .xls and .ppt,
      are converted to the matching Google format in a temporary copy that is
      read and then deleted; .txt and .csv are returned as they are. Anything
      else, PDFs included, returns an Unsupported file type error. A Sheet read
      through the Drive reader is one tab, the first visible one unless another
      is named, with every row and column that holds data, in parts when it is
      long. A Doc read through it returns the same
      text the Docs read tool returns, tables, links, headers, footers, and
      footnotes included.
  - q: Does reading a Drive file download it to my computer?
    a: >-
      No. Reading happens server-side and the text comes back in the response, so
      nothing is downloaded to a local filesystem and a large file does not have
      to pass through the conversation to be read.
  - q: Can it copy a folder in Drive?
    a: >-
      No. Google Drive refuses to copy a folder and answers with a 403 that reads
      like a permissions problem. It is not one, and retrying with wider access
      will not change it. Files copy fine, optionally into another folder.
  - q: Should I copy a template or ask the agent to rebuild it?
    a: >-
      Copy it. Rebuilding a document from scratch gives you something that looks
      close and drifts a little each time, while a Drive copy carries the
      original's tabs, formatting and formulas exactly, because it is the same
      file. Copy first, then fill in the copy.
  - q: Does renaming a file in Drive change anything else about it?
    a: >-
      No. The Drive rename tool changes the name only, and the file's content,
      location and sharing are untouched. It works on any file or folder the
      account can edit.
---

DataToRAG is an MCP server whose Google Drive tools let an agent search across your Drive, read file contents, and organize files into folders.

Reading happens server-side: the text comes back in the response, so nothing is
downloaded to a local filesystem and a large file does not have to pass through
the conversation to be read.

## Google Drive tools

| Tool | Description |
|------|-------------|
| `drive_search` | Search files using Drive query syntax, e.g. `name contains 'report'` or `mimeType='application/vnd.google-apps.spreadsheet'`. Returns names, IDs, types and modification dates, and the `account` it searched. `page_size` defaults to 20, at most 1000; when Drive has more matches, the answer says `truncated: true` |
| `drive_read_file` | Read a file's text content by file ID. Handles Google Docs, Sheets and Slides, Office `.docx`/`.xlsx`/`.pptx` and the older `.doc`/`.xls`/`.ppt` (converted automatically), and `.txt`/`.csv`. Returns the extracted text directly, with no local download, and a `coverage` field that says what the read left out. For a Doc or Word file, `tab` and `start_index` work as they do on `docs_get`; for a deck or PowerPoint file, `start_slide` and `end_slide` work as they do on `slides_get`; for a Sheet or Excel file, `tab` names the tab, and `start_row` and `max_rows` read a range of rows |
| `drive_create_folder` | Create a new folder, optionally inside a parent folder |
| `drive_rename_file` | Rename a file or folder by ID. Changes the name only: content, location and sharing are untouched. Works on any file or folder the account can edit |
| `drive_upload_file` | Put a file into Drive, named by a [file reference](/docs/file-references): an email, one of its attachments, a file from another connected account's Drive (as stored, or a Google file exported, such as a Doc as a PDF), a file your agent already holds (up to 1 MB), or a file you send from your computer through an upload link (up to 25 MB). The receipt includes the SHA-256 Drive reports for what it stored and whether it matches what was sent, and the owners and sharing of the folder it went into |
| `drive_copy_file` | Copy a file and name the copy in the same call, optionally into another folder with `parent_id`. The copy carries the original's tabs, formatting and formulas. With `convert: true`, an Excel, Word or PowerPoint file is copied as a Google Sheet, Doc or Slides file. With `target_mime_type`, the copy is converted to the Google type named, so a PDF or an image becomes a Google Doc with its text recognized, in the language `ocr_language` names when given. **Folders cannot be copied** |
| `drive_get_file` | Describe a file or folder by ID without reading its content: name, type, size, the folders it is in, owners, created and modified times, link, and whether it is in Trash |
| `drive_move_file` | Move a file or folder into another folder. It is removed from the folder it was in, so it ends up in one place; name, content and ID are unchanged |
| `drive_trash_file` | Move a file or folder to the Trash, where it can be restored for 30 days before Drive deletes it for good. People the file or folder is shared with can still open it until it is deleted for good; `drive_delete_trashed_file` deletes a trashed file or folder for good. Trashing a folder trashes what is inside it |
| `drive_delete_trashed_file` | Delete one file or folder for good. It has to have been moved to the Trash itself (`drive_trash_file` does that), and `expected_name` has to be its current name, compared exactly; otherwise nothing is deleted and the answer says why. Outside a shared drive, a folder is deleted with everything in it that you own; anything in it that someone else owns is not deleted. A file that is in the Trash only because its folder was trashed is deleted with that folder, not on its own. This cannot be undone from your account, and it ends access for everyone the item was shared with. In a shared drive only a manager can delete an item for good, and anywhere else only its owner. A skill run does not use this tool |
| `drive_share_file` | Share a file or folder with one person by email, as reader, commenter or writer. Google emails them unless `notify` is false, with your `message` if you give one. The answer lists who has access afterwards |
| `drive_get_file_permissions` | List who has access to a file or folder: each person, group, domain or link, with their role |
| `drive_list_recent_files` | The files you opened most recently, or with `by: "modified"` the most recently changed, with name, type, time and link. `page_size` defaults to 20 |

## What `drive_read_file` can and cannot read

| Type | Read as |
|------|---------|
| Google Docs, Sheets, Slides | Extracted text, the same extraction the dedicated tools use. A Sheet comes back as one tab, its first visible tab unless `tab` names another (a hidden one included), with every row and column that holds data; see [Reading a Sheet or Excel file](#reading-a-sheet-or-excel-file). A Doc comes back as `docs_get` returns it in text mode, from the same reader: its top tab (or the one `tab` names) with tables as rows, link addresses, and headers, footers, and footnotes. A deck comes back as `slides_get` returns it, from the same reader: each slide's text, tables, grouped shapes, speaker notes, number, and picture count |
| `.docx`, `.xlsx`, `.pptx`, and the older `.doc`, `.xls`, `.ppt` | Converted to the matching Google format in a temporary copy at the top of your own My Drive (beside the original when your storage is full), read, and the copy deleted |
| `.txt`, `.csv` | Returned as-is |
| Anything else, **PDFs included**, and an Office file Google could not convert | An `Unsupported file type` tool error that names the type and the `file_download_link` reference that downloads the file. It does not count against your plan |

Every read says what it left out in a `coverage` field beside the content:

- for a Sheet or Excel file, the tabs not read (hidden ones marked), every tab with its grid size, where the read tab's data ends, the tab's grid size against the range read, which rows the answer holds when it is not the whole tab, and `next` when the read stopped before the end;
- for a Doc or Word file, the tabs not read, and how many tables of contents (and, for a partial read, tables, links, headers, footers, and footnotes) were left out, with `next` when the read stopped before the end;
- for a deck, how many pictures, charts, and videos were skipped, which slides were read when they are not the whole deck, and `next` when the read stopped before the end;
- for an Office file, `temp_copy_left` with the temporary copy's id, only when Drive did not confirm that the copy was deleted, so you can remove it;
- for every file, whether the answer was cut at the size limit, and `complete`, which is true only when nothing was left out.

`coverage` counts what was left out; it does not return it. Answers are compact JSON, with the same keys as before.

### Reading a Sheet or Excel file

`content` is the tab's rows of cell values, every row as wide as the widest, and every row and
column that holds data. Only that tab's cells are read. `coverage.tab_list` names every tab with
whether it is hidden and its grid's rows and columns, and gives the tab read `used`, the range
from A1 to its last row and column holding data, such as `Wide!A1:AD1100`. `tab` reads another
tab by its title.

A read without `tab`, `start_row`, or `max_rows` reads A1:Z1000 as it did before, and returns
those cells, then the rest of the tab up to 100,000 characters more. The rest is read as one
bounded range with a short timeout of its own. When the rest does not fit, rows that came with
columns A to Z only are named in `coverage.rows.narrow`, the rows given past Z in
`coverage.also_returned`, and `coverage.next` holds the `tab` and `start_row` of the call that
returns them in full and goes on. When the rest is slow or cannot be read, the answer is the one
it gave before, with `coverage.rest_unread` saying why and `coverage.next` for the rest. When
A1:Z1000 alone passes the size limit, the answer is cut there as before, and `coverage.next`
returns the tab in parts. On such a read `coverage.grid.returned` and `complete` mean what they
meant before: `grid.returned` is the A1:Z1000 range the read returned before.
`coverage.also_returned` names the range `content` holds past it, and `coverage.whole_tab` is true
when every cell of the tab is in `content`.

A read with `tab`, `start_row`, or `max_rows` returns whole rows from `start_row` (1 when absent),
up to 100,000 characters or `max_rows` rows, and `coverage.next` holds the call that continues. It
reads a bounded range of rows from `start_row`, never the whole tab, with a short timeout; a read
that fails or times out is answered as an error that names the failure. Rows read past the answer
and found blank are named in `coverage.rows.blank`, and `coverage.next` skips them to the first row
not read, so following `coverage.next` to the end reaches every cell. Such a page's
`coverage.data_end` says that `sheets_get_metadata` with `include_used` reports where each tab's
data ends, for an agent that would rather jump than page through blank rows.
`coverage.rows.total` is the last row holding data, 0 for an empty tab, when the read knows it.
Pages joined by `coverage.next` hold every row once. A row too large to return even on its own is
named in `coverage.full_form_too_large`, and the read moves past it.

PDFs are the common surprise: the tool reads text out of documents, not out of
scanned or rendered pages. To read a PDF or an image, copy it with
`drive_copy_file` and `target_mime_type: "application/vnd.google-apps.document"`.
Drive recognizes the text, and the copy is a Google Doc the tools can read.

## Downloading a file from Google Drive

`drive_read_file` returns text. To get the file itself, name it with a [file reference](/docs/file-references):

- `{"type": "drive_file", "file_id": "<file id>"}` is a Drive file as stored, such as a PDF or an image.
- `{"type": "drive_export", "file_id": "<file id>", "format": "pdf"}` is a Google Doc, Sheet, or Slides file exported to a format. These have no stored file, so they need `drive_export`.

`file_download_link` takes either reference and answers with the file's name, size, and SHA-256, and a link that saves the file to your computer. The link works once and lasts ten minutes. `jira_add_attachment` and `notion_attach_file` take the same references, to put a Drive file on a Jira issue or a Notion page. In each case the file's content never enters the conversation. One file per call, at most 25 MB, or 20 MB for Notion.

## Scopes the Google Drive tools need

- `https://www.googleapis.com/auth/drive`

## Using Google Drive on more than one account

Every tool on this page takes an optional `account` argument: the email address
of the connected Google account to act on. Omit it and the default account is
used. Connect a personal and a work account and your agent can read from
one and write to the other in the same turn, without you switching profiles.

`drive_search` names the account it searched. When no `account` was passed and
more than one Google account is connected, the answer says it searched the
default and how many other accounts are connected.

## Example prompts for Google Drive

- "Find the latest Q2 revenue deck in my Drive"
- "Read the contents of the onboarding checklist doc and summarize it"
- "Create a new folder called 'April Reports' inside my Reports folder"
- "Search Drive for all spreadsheets modified in the last week"

## Copy a template instead of rebuilding it

`drive_copy_file` exists mainly for templates. Asking your agent to rebuild a document from
scratch gives you something that looks close and drifts a little each time. Copying gives you
the original's tabs, formatting and formulas exactly, because it is the same file. Copy first,
then fill in the copy.

Drive refuses to copy a **folder**, answering with a 403 that reads like a permissions problem.
It is not one, and retrying with wider access will not change it.

## Working with Excel, Word, and PowerPoint files in Drive

An `.xlsx` stored in Drive opens in the browser like a spreadsheet, but it is still an Excel
file, and the Sheets tools cannot open it. The same goes for `.docx` with the Docs tools and
`.pptx` with the Slides tools. When that happens the tool says so, and names the fix:
`drive_copy_file` with `convert: true` makes a Google Sheet, Doc or Slides copy, and the tools
work on that copy. The original stays as it was. `.xls`, `.doc` and `.ppt` convert the same way.

`drive_read_file` does not need this: it converts a temporary copy on its own, reads it, and
deletes it.
