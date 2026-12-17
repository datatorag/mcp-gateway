---
title: "Read a Gmail draft by its ID, mark a whole conversation as spam, and give labels a color"
date: "2026-12-17"
tags: ["gmail", "gws-mcp"]
connector: "google-workspace"
---

Three smaller additions to the Gmail tools. A call that does not use the new options answers
exactly what it answered before.

- **Read a draft.** The new `gmail_get_draft` reads one draft by its draft ID and answers its To,
  Cc, Bcc, subject, body, and attachments. `format` picks the body: text, text with each link's
  address kept, the HTML, or Gmail's snippet alone. `gmail_list_drafts` takes `view: "full"` to
  show each draft's To, subject, and snippet in the list.
- **Spam on a whole conversation.** `gmail_mark_spam` and `gmail_unmark_spam` take a `thread_id`
  in place of a `message_id` and move every message of the conversation in one call.
- **Label colors and visibility.** `gmail_create_label` takes a color (`background_color` and
  `text_color`) and where the label shows (`label_list_visibility`, `message_list_visibility`).
  `gmail_update_label` takes a color too. Colors come from Gmail's own label palette, and any
  other value is refused before anything changes, with the palette listed. Creating a label that
  already exists returns it as it is, with `settings_applied: false` when you asked for a color
  or a visibility.

Reading a draft runs without an approval prompt in the dashboard agent, like the other reads.
Every tool that changes the mailbox asks for approval exactly as before. Details are on the
[Gmail docs page](/docs/gmail).
