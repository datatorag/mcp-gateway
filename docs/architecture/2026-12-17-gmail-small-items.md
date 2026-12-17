# Gmail small items: reading a draft, drafts list content, thread spam, and label colors

Status: built. The third of three changes that bring the Gmail tools level with what a native
Gmail connector offers. The first covered search and reading, the second sending and drafts.
This one adds `gmail_get_draft` and changes `gmail_list_drafts`, `gmail_mark_spam`,
`gmail_unmark_spam`, `gmail_create_label`, and `gmail_update_label`.

## The rules

- **An existing caller is never broken.** Every parameter keeps its name and meaning, every answer
  key its name, type, and place, and a call that works today returns what it returns today. Each
  change is a new, optional parameter. The old calls are pinned by a test against the old code's
  own output, captured before the change: every request each tool sends Google, and every
  answer, refusals included. No old call's answer gains a key.
- **A field that became conditional keeps its old refusal.** `message_id` left the spam tools'
  required list, because `thread_id` may stand in its place. A call with neither is refused by
  the plugin in the words the gateway refused it in before, pinned against the old gateway's own
  output.
- **An existing label is not changed silently.** `gmail_create_label` on a name that exists
  returns the label as it is, with `existed: true`. A color or visibility given with that call is
  not applied, and `settings_applied: false` says so. A label the call created answers
  `settings_applied: true`. A call with only a name gets neither key.
- **Gmail's palette is checked before Gmail sees it.** A label color is a text color and a
  background color, each one of the 113 hex values Gmail's API Discovery document lists for
  `LabelColor`. Gmail refuses any other value, refuses one of the pair without the other, and
  colors only user labels. The plugin refuses an off-palette value, or half a pair, before any
  request, and the refusal lists the palette.
- **Spam on a thread is a thread move.** It goes through `users.threads.modify` with the labels
  Gmail's own Report spam and Not spam buttons apply, and answers each message's state as Gmail
  returned it, as the thread trash tools do. A message id and a thread id together are refused.
- **A draft read is one read.** `gmail_get_draft` reads the draft once, in full, and answers it as
  `gmail_read`'s text view answers a message, with the draft's own ids first and its Bcc, which a
  draft keeps. A header the draft lacks is `null`, so every answer has the same keys. The drafts
  list reads each draft's headers only when `view: "full"` asks, ten at a time, and a draft that
  cannot be read keeps its ids and is named in `not_read`, so one draft never costs the list.
- **Nothing new reaches the mail without the gate.** The new tool is a read, classified as one in
  the dashboard agent's snapshot and its read list. The changed tools keep their names, their
  annotations, and their classification, and the agent's approval gate is by name.
- **The test runner's send guard holds the new mailbox move.** Spam on a thread takes the thread
  move rule: every message in the thread carries the run's stamp, read at the moment of the call.
  Before this change a thread id with no message id was refused, so the tool failed closed until
  the rule existed.
- **Descriptions describe.** The new and changed tools are under the rule that a description says
  what a tool does, takes, and returns, and does not instruct its caller.

## What each tool takes

| Tool | New, all optional unless stated |
|------|---------------------------------|
| `gmail_get_draft` (new, read) | `draft_id` (required), `format`: `text`, `text_with_links`, `html`, `metadata` |
| `gmail_list_drafts` | `view`: `ids` (the default, as before) or `full` |
| `gmail_mark_spam`, `gmail_unmark_spam` | `thread_id`, in place of `message_id` |
| `gmail_create_label` | `background_color`, `text_color`, `label_list_visibility`, `message_list_visibility` |
| `gmail_update_label` | `background_color`, `text_color` |

A raw `users.drafts.get` through the raw API tool answers exactly as before: it gains no line
naming `gmail_get_draft`, because a leading line would move the API's JSON out of the answer's
first part, which an existing caller reads.

## What changes for an existing caller

A caller that sends exactly today's arguments:

- Gets the same requests sent to Google and the same answers, byte for byte, from all five changed
  tools, including the old refusals (a bad message id, an update naming nothing to change).
- A spam call with no id is refused in the same words as before, by the plugin now instead of the
  gateway.
- Sees one more tool, `gmail_get_draft`, and longer descriptions on the changed tools, on its next
  `tools/list`.
- Nothing else: no parameter renamed, no default changed, no key removed, retyped, or moved.

## Order against the registry

The gateway refuses an argument its registry row does not list, and lists only tools that have a
row. `gmail_get_draft` is one inserted row; the five changed tools are one updated row each. The
image ships first, carrying the plugin; until the rows change, the new parameters are refused at
the gateway, the new tool is not listed, and every old call works as before. The rows come from
the usual generated pair after the image ships.
