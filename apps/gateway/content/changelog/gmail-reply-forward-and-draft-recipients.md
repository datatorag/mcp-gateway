---
title: "Gmail replies take a To, Cc, and Bcc, a new email can join a thread, and drafts can reply or change one part"
date: "2026-12-16"
tags: ["gmail", "gws-mcp"]
connector: "google-workspace"
---

More control over who an email reaches and where it lands. A call that does not use the new
options sends exactly what it sent before.

- **Choose a reply's recipients.** `gmail_reply` takes `to` and `cc`, which replace the
  recipients worked out from the original, and `bcc` for blind copies. `expected_to` now counts
  everyone the reply reaches, Bcc included, and refuses the reply, with nothing sent, when that
  is not exactly who you named.
- **Forward to several people.** `gmail_forward` takes several addresses in `to`, plus `cc` and
  `bcc`, and its answer reports who it went to.
- **Join an existing conversation.** `gmail_send` takes `thread_id`, and the new message goes
  into that thread. When its subject matches the thread's, it threads in your recipients' mail
  too, and the answer says whether it did.
- **Reply drafts.** `gmail_create_draft` takes `reply_to_message_id` and writes the reply as a
  draft, addressed, titled, threaded, and quoted the way `gmail_reply` would send it.
- **Change one part of a draft.** `gmail_update_draft` takes `merge: true` and keeps everything
  you do not pass, files included. `cc: ""` clears a field. Without `merge`, an update still
  replaces the whole draft.

One fix to the search and list paging from earlier today: an empty `page_token` on
`gmail_search` or `gmail_list` now reads as no page token and answers the usual list. For a day it
turned on the paged answer and sent Gmail an empty token.

Every tool that sends or addresses mail still asks for approval in the dashboard agent exactly as
before. Details are on the [Gmail docs page](/docs/gmail).
