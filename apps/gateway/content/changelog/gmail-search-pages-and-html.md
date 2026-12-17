---
title: "Gmail search answers a page at a time, and reads an email's HTML and links"
date: "2026-12-16"
tags: ["gmail", "gws-mcp"]
connector: "google-workspace"
---

Three additions to the Gmail search and read tools. A call that does not ask for them gets the
same answer it got before.

- **Paging on request.** `gmail_search` and `gmail_list` take `paged: true`, and then answer
  `count`, `messages`, `has_more`, `next_page_token`, and `result_size_estimate`. Pass the token
  back as `page_token` for the next page. `view: "ids"` answers ids alone, without reading each
  message.
- **HTML and links kept.** `gmail_read` takes `format`, and `gmail_read_thread` takes
  `body_format`: `html` adds the email's HTML as its sender wrote it, and `text_with_links` turns
  the HTML into text with each link's address after its text.
- **Spam and Trash on request.** `include_spam_trash: true` includes Spam and Trash in a search
  or list. Results are not filtered; a message in Spam or Trash carries that label.

Search and list rows also carry `cc` when a message has one. Details are on the
[Gmail docs page](/docs/gmail).
