---
title: "Gmail"
searchTitle: "Gmail MCP Server: Search, Send, and Reply | DataToRAG"
description: "Gmail tools in the DataToRAG MCP server: search, read whole threads, send, reply, forward, and draft with attachments, and manage labels, trash, and spam."
order: 1
section: "connectors"
connector: "google-workspace"
faqs:
  - q: Can DataToRAG send and reply to email, or only read it?
    a: >-
      It sends. The Gmail tools cover sending a new message, replying to an
      existing thread and forwarding a message, alongside creating, updating,
      sending and deleting drafts. Sending, replying, forwarding, creating a
      draft and updating one can attach files. Searching and reading use Gmail's own query syntax.
  - q: Can it attach files to an email?
    a: >-
      Yes. Sending, replying, forwarding, creating a draft and updating one take
      up to 10 files and 25 MB per message: Drive files by id, or a file
      reference to another email, one of its attachments, a file your agent
      holds or a file you upload. A PDF, an image or any other file is attached
      as it is. A Google Doc, Sheet or Slides deck passed by id goes in as a
      link in the body, the way Gmail sends one, unless you ask for it as a file
      such as a PDF, a Word document or a spreadsheet.
  - q: Can an image show inside the email instead of at the bottom?
    a: >-
      Yes. Reference the Drive image in the HTML body as cid followed by its
      filename, and it renders in place, the same structure Gmail builds when you
      paste an image into a message. An image nothing references is attached at
      the bottom as usual.
  - q: Can a reply go to different people than the original, or carry a Bcc?
    a: >-
      Yes. A reply works out its To and Cc from the original the way Gmail's
      Reply does, and to and cc on the call replace them, while bcc adds blind
      copies. A forward takes several addresses in to, and cc and bcc too. Pass
      expected_to on a reply and it is refused, with nothing sent, unless it
      would reach exactly the people named, Bcc included.
  - q: Can I change one part of a draft and keep the rest?
    a: >-
      Yes, with merge true on the draft update: the draft is read first and
      everything the call does not pass is kept, its files included. Without
      merge, an update replaces the whole draft, as it always has.
  - q: Does forwarding keep the original attachments?
    a: >-
      Yes. A forward carries the original message's attachments, and its inline
      images that carry a filename, counted in the 25 MB limit. Pass include_original_attachments
      false to forward the text alone.
  - q: How does DataToRAG archive an email?
    a: >-
      By removing the INBOX label. The Gmail label tool adds or removes labels on
      one message or several, and removing INBOX archives a message while
      removing UNREAD marks it read.
  - q: Can it mark a lot of messages read at once?
    a: >-
      Yes. The Gmail mark-read tool takes a single message or a batch of up to
      1,000 message IDs. For label changes beyond read state, DataToRAG uses the
      label tool instead.
  - q: If I delete a Gmail label, do the messages go too?
    a: >-
      No. Deleting a label removes it from every message carrying it, and the
      messages themselves are not deleted. Gmail's system labels, including
      INBOX, UNREAD and SENT, cannot be deleted at all.
  - q: Can it save an email attachment to Drive?
    a: >-
      Yes. One Gmail tool saves an email attachment straight to Google Drive,
      streamed from Gmail into Drive so a large file arrives whole, and
      DataToRAG's search tool can find the messages carrying attachments first
      using Gmail's own query syntax.
  - q: Will my Gmail signature be added to mail DataToRAG sends?
    a: >-
      Yes, the one set in Gmail for your default sending address. Nothing needs
      configuring. A draft you wrote in Gmail from an alias gets that alias's
      signature when DataToRAG sends it. On a new message the signature closes
      the body, and on a reply or forward it sits under your note and above the
      quoted message. Pass signature false on the call to send a message exactly
      as written.
  - q: Are drafts signed as well?
    a: >-
      Yes. The DataToRAG draft tools sign a draft the way Gmail's own Compose
      does, and sending a draft adds a signature only to one that has none, so a
      draft is never signed twice.
  - q: Why does the signature look like it is missing?
    a: >-
      Usually because of where it lives rather than whether it was added. A signed
      message goes out with a plain-text and an HTML version and the signature is
      in the HTML version only, and Gmail's mobile apps fold a signature they recognize
      behind the three-dot button, where it is still part of the message. Every
      send response also carries a signature field saying which happened: applied,
      none_set when the account has no signature in Gmail, suppressed when you
      passed signature false, already_present when the body already ended with it,
      unavailable when it could not be read and the message went out unsigned,
      or skipped_unsupported_draft when the draft is in a format DataToRAG sends
      untouched rather than rewrites.
  - q: What Gmail permission does DataToRAG ask for?
    a: >-
      One Gmail scope, gmail.modify. That scope covers everything the Gmail
      tools do in your mailbox: searching, reading, sending, replying,
      forwarding, drafting, trashing, reporting spam and managing labels. Attaching a Drive file or saving
      an attachment to Drive also uses the Drive access you grant when you
      connect Google Workspace, and sending one tab of a Sheet as csv or tsv
      reads it through Sheets.
---

DataToRAG is an MCP server whose Gmail tools let an agent work in your inbox: searching, reading messages and whole threads, composing with files attached, labeling, trashing, reporting spam, and organizing messages.

![A gmail_send call with its to, subject and body arguments, and the message id, thread id and SENT label it returned](/docs/gmail-send.png)

## Gmail tools

| Tool | Description |
|------|-------------|
| `gmail_search` | Search emails using Gmail query syntax (e.g., `from:boss subject:Q2 has:attachment`). Results include flattened from/to/cc/subject/date, the snippet, and labels. `paged: true` or a `page_token` answers a page at a time, `view: "ids"` answers ids alone, and `include_spam_trash: true` includes Spam and Trash. See [Searching a page at a time](#searching-a-page-at-a-time) |
| `gmail_list` | List recent messages from your inbox, or one label, with flattened from/to/cc/subject/date fields. Takes the same `paged`, `page_token`, `view`, and `include_spam_trash` as `gmail_search` |
| `gmail_read` | Read a full email by message ID. `text_only` returns a compact view (flattened headers, decoded text body, attachment metadata with each attachment's part id); `max_body_chars` truncates long bodies. `format` picks the view: `full`, `text`, `text_with_links` (the text with each link's address kept), or `html` (the text plus the email's HTML). See [Reading an email's HTML and links](#reading-an-emails-html-and-links) |
| `gmail_read_thread` | Read a whole conversation by its thread ID (the `threadId` in a search, list or read result): every message from oldest to newest in one call, drafts and messages in Trash included and marked. `depth: "full"` (the default) gives each message's headers, text body and attachments with their part ids; `depth: "headers"` gives headers and snippet only, for a quick look at a long thread. Bodies are held to 200,000 characters together; past that, the oldest messages' bodies are left out and listed under `left_out` by message ID, to read with `gmail_read`. `body_format` takes `text`, `text_with_links`, or `html`, as `gmail_read`'s `format` does. |
| `gmail_send` | Send a new email, with Drive files in `attachments`. `thread_id` sends it into an existing conversation. Your Gmail signature is added; `signature: false` sends without it. See [Sending into a conversation](#sending-into-a-conversation) |
| `gmail_reply` | Reply to an existing thread, addressed the way Gmail's Reply button does it; `reply_all: true` includes everyone on the original. `to` and `cc` replace the worked-out recipients and `bcc` adds blind copies. Takes Drive files in `attachments`. Your Gmail signature goes under your note, above the quoted message |
| `gmail_forward` | Forward a message to one or more recipients, with `cc` and `bcc` if you want them, signed the same way as a reply. Carries the original's attachments unless `include_original_attachments: false`; `attachments` adds Drive files |
| `gmail_create_draft` | Create a draft without sending, with Drive files in `attachments`. With `reply_to_message_id` it is a reply draft, built the way `gmail_reply` builds a reply. Your Gmail signature is added to the draft; `signature: false` leaves it out. See [Reply drafts](#reply-drafts) |
| `gmail_update_draft` | Update an existing draft. By default this replaces the whole draft: files it held are dropped unless passed again in `attachments`. `merge: true` keeps everything the call does not pass. See [Changing part of a draft](#changing-part-of-a-draft) |
| `gmail_send_draft` | Send an existing draft. A draft that already carries the signature is sent unchanged; one without gets it, including a draft that holds files |
| `gmail_delete_draft` | Delete a draft for good. It is removed at once, not moved to Trash |
| `gmail_get_draft` | Read one draft by its draft ID: its To, Cc, Bcc and subject, its body, and its attachments. `format` takes `text` (the default), `text_with_links`, `html`, or `metadata` (Gmail's snippet in place of the body). See [Reading a draft](#reading-a-draft) |
| `gmail_list_drafts` | List the drafts in the mailbox: each draft's ID, the ID of the message it holds and its thread, optionally narrowed with a Gmail search `query`. `view: "full"` adds each draft's To, subject, and snippet. The draft ID feeds `gmail_get_draft`, `gmail_update_draft`, `gmail_send_draft` and `gmail_delete_draft` |
| `gmail_mark_read` | Mark messages as read, for a single message or a batch of up to 1,000 IDs. With no labels given it removes UNREAD; with `add_labels` or `remove_labels` given it applies exactly those and nothing else. For label changes beyond read state, use `gmail_label_message` |
| `gmail_label_message` | Label many messages in one call: `message_ids` (up to 1,000) with `add_labels` and `remove_labels`, one `batchModify` request, a per-message outcome in the result; `message_id` for a single message; `thread_id` for every message of one conversation. Removing INBOX archives a message; removing UNREAD marks it read |
| `gmail_create_label` | Create a label. Nested labels use `/` in the name (e.g., `Alerts/Invoices`). Returns the created label, including its ID. Takes a color (`background_color` and `text_color`) and where it shows (`label_list_visibility`, `message_list_visibility`). If a label with that name already exists, it returns that label with `existed: true` instead of an error, unchanged. See [Label colors](#label-colors) |
| `gmail_list_filters` | List the mailbox's Gmail filters with their criteria and actions. Read-only; useful for seeing why a message was archived or labeled before anyone read it. Filters cannot be created or deleted here; see "What the Gmail tools cannot do" |
| `gmail_list_labels` | List every label, system and user-created, with its ID, name, and type. Label IDs feed `gmail_label_message`, `gmail_update_label`, and `gmail_delete_label` |
| `gmail_update_label` | Rename a label, or change its visibility or its color. Takes the label ID, not the name. Renaming keeps the label on already-labeled messages |
| `gmail_delete_label` | Delete a label by ID. The label is removed from every message carrying it; the messages themselves are not deleted. System labels (INBOX, UNREAD, SENT) cannot be deleted |
| `gmail_save_attachment_to_drive` | Save an email attachment directly to Google Drive. The file streams from Gmail into Drive, so a large attachment arrives whole |
| `gmail_get_attachment` | Describe one attachment by message ID and part ID: file name, type, size and a current attachment ID. A text attachment (plain text, CSV, JSON, XML, HTML, calendar files) of up to 0.5 MB comes back as text; anything else, or anything larger, is described with its size and no content. File bytes are never returned as base64 |
| `gmail_trash` | Move one message to Trash. It stays there for 30 days before Gmail deletes it, and `gmail_untrash` restores it before then |
| `gmail_untrash` | Take one message out of Trash |
| `gmail_trash_thread` | Move every message of a conversation to Trash in one call |
| `gmail_untrash_thread` | Take every message of a conversation out of Trash |
| `gmail_mark_spam` | Report one message as spam: it moves to the Spam folder and leaves the inbox. `thread_id` in place of `message_id` reports every message of a conversation |
| `gmail_unmark_spam` | Take one message out of Spam and back to the inbox. `thread_id` in place of `message_id` does it for every message of a conversation |

## Searching a page at a time

`gmail_search` and `gmail_list` answer a list of at most `max_results` messages (10 unless you pass more), or the sentence `"No messages found."` when nothing matches. That list says nothing about whether more messages matched.

Pass `paged: true` and the answer is one object, whatever matched:

```json
{ "count": 2, "messages": [ ... ], "has_more": true,
  "next_page_token": "18186386278957050548", "result_size_estimate": 201 }
```

- `has_more` says whether another page exists, and `next_page_token` reads it: pass it back as `page_token` with the same query. On the last page it is `null`.
- `result_size_estimate` is Gmail's own estimate of how many messages match in all.
- With nothing matched the answer is `{"count": 0, "messages": [], "has_more": false, "next_page_token": null, "result_size_estimate": 0}`.

`view: "ids"` answers each message's `id` and `threadId` without reading the message, which makes a long list fast. Otherwise each message is read for its headers, ten at a time.

**Spam and Trash.** Gmail leaves Spam and Trash out of a search unless the query names them (`in:spam`, `in:trash`, `in:anywhere`). `include_spam_trash: true` includes them for any query. Results are not filtered: a message in Spam or Trash carries the `SPAM` or `TRASH` label, and its sender, subject, and snippet are the sender's own words.

**Search syntax.** Dates are `after:2026/12/01` and `before:2026/12/16`, or relative, as `newer_than:2d`. A phrase or an id with hyphens goes in double quotes. `label:` takes a label's name with spaces written as dashes, as `label:client-work`, and `category:` takes `primary`, `social`, `promotions`, `updates`, or `forums`.

## Reading an email's HTML and links

`gmail_read` takes `format`, and `gmail_read_thread` takes `body_format`, for the body you get back:

| View | What the body is |
|------|------------------|
| `text` | The plain-text version, or the HTML version turned into text. The same as `text_only: true` |
| `text_with_links` | The HTML version turned into text, with each link's address after its text, as `the plan (https://example.com/plan)`. It reads the HTML version even when the message also has a plain-text one; a message with no HTML version returns its plain text |
| `html` | The `text` body, plus `html_body`: the email's HTML exactly as its sender wrote it |
| `full` | `gmail_read` only, and its default: Gmail's own message JSON |

The HTML in `html_body` is the sender's, and the answer says so in `html_origin`. HTML over 512 KB is cut, with a note saying how much, and `max_body_chars` cuts `html_body` as it cuts the text. In a thread, `html_body` counts toward the 200,000 characters.

Calling `gmail_read` with only `text_only`, or with no format, returns exactly what it always did.

## Attaching files to a Gmail message

`gmail_send`, `gmail_reply`, `gmail_forward`, `gmail_create_draft` and `gmail_update_draft` take an `attachments` list: at most 10 entries per call and 25 MB per message in total. Each entry is a Drive file id, `{"file_id": "<id>", "as": "<format>"}` to send a Google Doc, Sheet or Slides deck as a file, or a [file reference](/docs/file-references) to an email, an email attachment, a file your agent holds or a file you uploaded.

- A PDF, an image, a zip or any other Drive file is attached as it is.
- A Google Doc, Sheet or Slides deck passed by id alone goes in as a link in the body, in both the plain and HTML versions, the way Gmail sends one. Nothing changes who can open it; sharing is up to you.
- With `as`, it is exported and attached. The formats Google offers for each:

| File | `as` |
|------|------|
| Google Docs | `pdf`, `docx`, `txt`, `html`, `md`, `rtf`, `odt`, `epub` |
| Google Sheets | `pdf`, `xlsx`, `csv`, `tsv`, `html`, `ods` |
| Google Slides | `pdf`, `pptx`, `txt`, `odp` |

- `csv` and `tsv` export one tab. Add `"tab": "<title>"` to choose it; otherwise the leftmost tab goes. The response always says which tab, for example `exported tab Sheet1 of 3`.
- A Sheet as `html` arrives as a `.zip` of pages, one per tab. Slides as `txt` is the slides' visible text only.

**Inline images.** Reference an attached image in `html_body` as `<img src="cid:FILENAME">`, where `FILENAME` is its Drive filename with any character other than letters, digits, dot, dash and underscore replaced by an underscore. It renders in place instead of at the bottom, and is not listed again as an attachment.

**Forwarding.** `gmail_forward` carries the original message's attachments, and its inline images that carry a filename, counted in the 25 MB limit but not in the 10 entries. `include_original_attachments: false` forwards the text alone.

**Refusals come first.** A folder, a format a file cannot take, an unknown tab, a missing or unshared id, two attachments with the same filename, or files whose sizes add up to more than 25 MB is refused before anything is downloaded or sent, and the refusal names the file. A Google Doc, Sheet or Slides deck exported with `as` has no size until Google renders it, so it is counted as it downloads; one that takes the total past 25 MB stops the message before it is sent, and nothing goes out.

**The response says what happened.** Each entry is reported in an `attachments` field as `attached`, `inline`, `linked` or `exported`, with its size and SHA-256, or its link for a file sent as a link. A call with no attachments has no such field, except a forward that carried the original's files, which reports those.

Files can come from Drive or from a file reference: another email, one of its attachments, a file your agent already holds, or a file you send through an upload link. See [Moving files between services](/docs/file-references).

## Saving an email or an attachment

A whole email, or one of its attachments, can be saved without its content entering the conversation. Both tools take a [file reference](/docs/file-references): `{"type": "gmail_message", "message_id": "<message id>"}` for the email as its original `.eml` file, or `{"type": "gmail_attachment", "message_id": "<message id>", "part_id": "1"}` for one attachment, by the part id `gmail_read` lists.

- **To Drive.** `drive_upload_file` puts the file in Drive. Its receipt gives the SHA-256 of what was sent, the SHA-256 Drive reports for what it stored, and whether the two match.
- **To your computer.** `file_download_link` answers with the file's name, size, and SHA-256, and a link that saves the file. The link works once and lasts ten minutes.

Each takes one file per call, at most 25 MB. For a larger attachment, `gmail_save_attachment_to_drive` streams it into Drive.

## How a Gmail reply chooses its recipients

`gmail_reply` takes the message to answer and works out the recipients from that message's own headers, the way Gmail's Reply button does:

- To the Reply-To address when the message has one, otherwise to its sender.
- To the people the message was sent to, when it is a message you sent.
- With `reply_all: true`, the original's other To recipients are added to To and its Cc recipients to Cc. Your own addresses, including your send-as aliases, are left out. It is off unless you pass it.

One reply takes at most 100 addresses. A reply that would go to more is refused and nothing is sent.

**The response says who it went to.** A sent reply carries `to`, and `cc` when there is one. When a Reply-To meant the original's sender is not among the recipients, it also carries `reply_to_used: true` and `original_from`, so the difference between who wrote and who was answered is visible.

**Choosing the recipients yourself.** `to` and `cc` on `gmail_reply` replace the To and Cc worked out from the original, and `bcc` adds blind copies, which the original never supplies. Each takes one or more addresses, comma separated, with display names allowed (`Dana Wu <dana@example.com>`). A field you leave out is worked out as above, so `cc` alone keeps the usual To, and `cc: ""` sends the reply with no Cc. An empty `to` is refused, and so is an entry that does not read as one address, so a reply never goes to fewer people than you wrote. The threading and the quoted message are the same either way. The response adds `bcc` when you gave one, and `overridden` naming the fields you gave in place of worked-out ones.

**`expected_to` is a guard for when it matters.** Worked-out recipients come from the original message's headers, and a Reply-To can name someone other than the sender you see. Pass `expected_to` with the address or addresses, comma separated, that you mean the reply to reach, and the reply is refused before anything is sent unless it would go to exactly those: every To, Cc, and Bcc address the reply carries, whether worked out or given. Order and letter case are ignored. The refusal lists who the reply would have gone to, so the next call can name them or go to someone else. Recipients you give in `to`, `cc`, and `bcc` are ones you wrote yourself; the only addresses a reply can carry that you did not write are the worked-out ones, for a field you left out.

## Forwarding to several people

`gmail_forward` takes one or more addresses in `to`, comma separated, and `cc` and `bcc` for copies and blind copies. The forwarded block shows the To list. The response reports `to`, and `cc` and `bcc` when you gave them. An address already in `to` is not listed again in Cc on delivered copies, because Gmail drops the duplicate.

## Sending into a conversation

`gmail_send` with `thread_id` sends a new message into an existing conversation. It reads the thread and picks the newest message that is not a forward, was not addressed by its sender to themselves, and that every recipient received: each `to`, `cc`, and `bcc` address appears in that message's From, To, or Cc. Yours goes into that thread for you and replies to that message, which your recipients received, with its `In-Reply-To` and `References` headers. That normally groups it for them too, when the subject matches (a `Re:` or `Fwd:` aside). The tool does not report how their mail filed it: their mail decides that, and the sender cannot see it. When two of a recipient's conversations share the subject and both reference the original, for example, Gmail on their side picks one. The recipients are still exactly the `to`, `cc`, and `bcc` you pass.

Two kinds of message are passed over. A forward starts a new conversation on the recipient's side, so a reply threaded on one would land there. A message counts as a forward when its subject starts with `Fwd:` or `Fw:`, or when the start of its body carries Gmail's forwarded-message marker. A message whose sender is among its own To or Cc (someone writing to themselves, perhaps with others copied) is held twice in that sender's mailbox, the sent copy and the delivered one, and Gmail can put the two in different conversations, so a reply threaded on it could land in either. Bcc is not read, because it does not show on every copy.

The response adds `thread_id`, `replied_to`, `threaded_for_recipients`, and `threading_note`. `replied_to` describes the message yours replied to: its Gmail `message_id`, its `from`, and its `date`. It is absent when no reply headers were sent. `threaded_for_recipients` is `false` on every send, because your recipients' mail decides how the message is grouped for them and the tool cannot see it, and `threading_note` says so. It names a more specific reason first when there is one: someone was never on the thread, the thread holds only forwards and messages their senders addressed to themselves, that message has no Message-ID, or the subject differs. In each case the message is still sent into your thread. An empty `thread_id` is no thread.

## Reply drafts

`gmail_create_draft` with `reply_to_message_id` writes a reply as a draft, built by the same steps `gmail_reply` uses: addressed to the original's Reply-To or sender (everyone on it with `reply_all: true`), titled `Re:` and the original's subject, in the original's thread with its `In-Reply-To` and `References`, and quoting the original under your body. `to`, `cc`, and `bcc` work as they do on a reply. `subject` is not taken with `reply_to_message_id`, since the reply's subject comes from the original.

The response carries the usual draft fields, plus `to`, `cc` when there is one, `bcc` when you gave one, `in_reply_to` (the message replied to), `overridden` when you gave `to` or `cc`, and `reply_to_used` and `original_from` when a Reply-To redirected it. Nothing is sent until the draft is sent, from Gmail or with `gmail_send_draft`.

Without `reply_to_message_id`, `to` and `subject` are required, as before.

## Changing part of a draft

`gmail_update_draft` replaces the whole draft unless you pass `merge: true`. A call without `merge` works exactly as before: `to` and `subject` are required, and anything you do not pass, files included, is dropped.

With `merge: true` the draft is read first and everything you do not pass is kept: To, Cc, Bcc, Subject, the body, the `In-Reply-To` and `References` headers, the thread, and the files.

- **Clearing a field.** `cc: ""` or `bcc: ""` removes it. `to` and `subject` cannot be emptied.
- **The body.** `body`, `html_body`, or both replace the whole body, signed as usual. With neither, the stored body is kept exactly as it is, signature included, and `signature` reads `unchanged`.
- **Files.** With no `attachments`, the draft's files, inline images included, are carried over. `attachments` replaces them, and `attachments: []` removes them all.

The response adds `merged: true` and `kept`, naming what was carried over, for example `["to", "cc", "body", "attachments"]`.

## Reading a draft

`gmail_get_draft` takes a draft ID, the `id` that `gmail_create_draft` answers or the `draft_id` that `gmail_list_drafts` lists, and answers the draft's `draft_id`, `message_id`, and `thread_id`, then its `to`, `cc`, `bcc`, and `subject` (each `null` when the draft has none), its `body`, and its `attachments` with their part ids. `format` chooses the body the way `gmail_read`'s does: `text`, the default; `text_with_links`, which keeps each link's address; `html`, which adds `html_body`; or `metadata`, which gives Gmail's `snippet` in place of the body. A draft that has been sent or deleted no longer exists and answers as not found.

`gmail_list_drafts` answers ids alone by default, as it always has. With `view: "full"` each draft also carries its `to`, `subject`, and `snippet`, read one draft at a time behind the list (ten at once). A draft that could not be read, for example one sent while the list was read, keeps its ids and is named in `not_read`.

## Label colors

`gmail_create_label` and `gmail_update_label` take `background_color` and `text_color`, given together. Gmail colors labels from a fixed palette of 113 hex values (for example `#4a86e8` with `#ffffff` text), and takes no other value: a color outside it, or one without the other, is refused before anything is created or changed, and the refusal lists the palette. Gmail colors only the labels you create, so a system label such as INBOX takes no color.

`gmail_create_label` also takes `label_list_visibility` (`labelShow`, `labelShowIfUnread`, or `labelHide`) and `message_list_visibility` (`show` or `hide`). When a label with that name already exists, it is returned as it is, with `existed: true`, and nothing you passed is applied to it; when you passed a color or a visibility, `settings_applied: false` says so. A label the call created answers `settings_applied: true`. A call with only a name answers exactly as before.

## How your Gmail signature is added

Mail sent with `gmail_send`, `gmail_reply`, `gmail_forward` or `gmail_send_draft` ends with the signature set in Gmail for your default sending address. Nothing needs configuring. A draft written in Gmail from an alias is signed with that alias's signature when `gmail_send_draft` sends it.

- On a new message the signature closes the body. On a reply or forward it sits under your note and above the quoted message.
- `gmail_create_draft` and `gmail_update_draft` sign the draft as Gmail's Compose does. `gmail_send_draft` adds a signature only to a draft that has none, so a draft is never signed twice. A draft that holds files is signed in its text and its files are sent as they are.
- Pass `signature: false` to send a message exactly as written.
- A signed message goes out with a plain-text and an HTML version. The signature is in the HTML version only.

Every send response carries a `signature` field:

| Value | Meaning |
|-------|---------|
| `applied` | The signature was added |
| `none_set` | The account has no signature in Gmail |
| `suppressed` | You passed `signature: false` |
| `already_present` | The body already ended with the signature, so it was not added again |
| `unavailable` | The signature could not be read; the message was sent unsigned |
| `skipped_unsupported_draft` | The draft's format is one we send untouched rather than rewrite |
| `unchanged` | `gmail_update_draft` with `merge: true` and no body kept the stored body as it was, with whatever signature it held |

Gmail's mobile apps fold a signature they recognize behind the three-dot button. The signature is still in the message.

## When Google is busy

Google refuses a request when one account has too many in flight at once, which happens when an agent runs several searches or reads together. A read that Google refuses this way is tried again inside the same call, up to three requests in all with a short wait between them, so it normally returns its results and you see nothing. If Google keeps refusing, the call fails with Google's message and a note that the failure is transient; running it again a little later is the fix.

A send is never retried. `gmail_send`, `gmail_reply`, `gmail_forward`, `gmail_send_draft` and every other tool that changes something make one attempt and report what Google answered, so nothing can go out twice.

## Scopes the Gmail tools need

- `https://www.googleapis.com/auth/gmail.modify`

Attaching Drive files and saving attachments to Drive also use the Drive access granted when you connect Google Workspace, and a Sheet sent as `csv` or `tsv` is read through Sheets.

## What the Gmail tools cannot do

- Turning the vacation responder (out-of-office) on or off, or changing its message. That needs a Google scope DataToRAG does not request.
- Creating or deleting Gmail filters. Filters can be listed with `gmail_list_filters`; changing them needs a Google scope DataToRAG does not request, so do that in Gmail's settings.

## Using Gmail on more than one account

Every tool on this page takes an optional `account` argument: the email address
of the connected Google account to act on. Omit it and the default account is
used. Connect a personal and a work account and your agent can read from
one and write to the other in the same turn, without you switching profiles.

## Example prompts for Gmail

- "Search my inbox for emails from @acme.com in the last week and summarize the key asks"
- "Read the whole thread with Acme about the renewal and tell me what we still owe them"
- "Draft a reply to the latest email from Sarah declining the meeting politely"
- "Find all unread emails with attachments and save the attachments to my Reports folder in Drive"
- "Forward the Q2 report email to the marketing team with a note"
- "Email the Q3 board deck to Sarah as a PDF, with the budget sheet attached as xlsx"
- "Draft a reply with our logo inline at the top and the signed contract from Drive attached"
- "Draft replies to every unanswered client email from this week, then send the drafts I approve"
- "Create an Alerts/Invoices label, apply it to every email from our billing provider this month, and archive them"
