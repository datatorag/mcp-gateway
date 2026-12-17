# Gmail search and reading: paging and body formats

Status: built. The first of three changes that bring the Gmail tools level with what a native Gmail
connector offers. This one covers `gmail_search`, `gmail_list`, `gmail_read`, and
`gmail_read_thread`. Sending and drafts, and the smaller items, follow.

## The rules

- **An existing caller is never broken.** Every parameter keeps its name and meaning. Every answer
  key keeps its name and type, and its place: new keys follow the old ones. A call that works today
  returns at least what it returns today. New behavior is a parameter that asks for it, or a key
  added after the old ones. Anything else is a break, named to a person before it is built.
- **The old call is pinned by a test.** The four tools called with only the arguments they took
  before answer the old type, the old keys in their old order with their old types, and the old
  values, including the sentence `"No messages found."` for a search that matches nothing.
- **A new answer shape is opt-in, for good.** A search or list answers a list, or the sentence,
  unless the caller asks for the paged answer (`paged: true`, or a `page_token`). The paged answer
  has one shape whether or not anything matched: `count`, `messages`, `has_more`,
  `next_page_token` (null on the last page), and `result_size_estimate`. A `page_token` with
  `paged: false` is refused, since the two ask for different shapes.
- **A cut is said when it is asked about.** The list answer cannot say that more matched without
  changing its type, so the description says where the list is cut and how to ask for the paged
  answer, which says it.
- **One call per result is bounded.** A search reads each message it lists, at most ten at a time,
  and in list order. `view: "ids"` answers from the list call alone.
- **The default text is the text it was.** `text_only` and the default answer exactly what they
  answered. Link targets are kept only in a new view, `text_with_links`, by a converter beside the
  existing one, which is not changed. That view reads the HTML part even when a plain part exists,
  since the plain part often carries no link targets. The new converter makes one forward pass,
  like the old one, so a sender's markup cannot make it slow.
- **The sender's words are marked as the sender's.** The `html` view's `html_body` is the HTML as
  the sender wrote it, under the same size caps as the text view, with a note saying so.
  Descriptions say that results are not filtered and that a `SPAM` or `TRASH` label marks mail in
  Spam or Trash. Spam and Trash are included only on request (`include_spam_trash`).
- **Descriptions describe.** The four tools are under the rule that a description says what a tool
  does, takes, and returns, and does not instruct its caller.

## What each tool takes

| Tool | New, all optional |
|------|-------------------|
| `gmail_search`, `gmail_list` | `paged`, `page_token`, `include_spam_trash`, `view` (`metadata` or `ids`) |
| `gmail_read` | `format` (`full`, `text`, `text_with_links`, `html`) |
| `gmail_read_thread` | `body_format` (`text`, `text_with_links`, `html`) |

Search and list rows gain `cc` when the message has one, after the keys they already had.

## Order against the registry

The gateway refuses an argument its registry row does not list. Until the four rows are updated,
the new parameters are refused at the gateway and every old call works as before. The rows are
updated by the usual generated pair after the image ships.
