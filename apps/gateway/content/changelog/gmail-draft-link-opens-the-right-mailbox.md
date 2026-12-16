---
title: "A draft's link now opens the mailbox of the account the draft was made in"
date: "2026-12-16"
tags: ["gmail", "gws-mcp"]
connector: "google-workspace"
---

`gmail_create_draft` and `gmail_update_draft` answer a `gmail_url` that opens the draft in Gmail.
That link used to point at the first Google account signed in to your browser, so for any other
connected account it opened the wrong mailbox, where the draft was not there.

The link now names the account the draft was made in, so it opens that mailbox whichever account
your browser signed in to first.

The answer is otherwise the same: the same `gmail_url` key, still a link, with the same keys
around it. Two kinds of draft still answer the old link for now: a draft with a file passed by
reference (an email or attachment from another mailbox, or a file uploaded through a link), and a
draft made from the tool tester on a connection's dashboard page.
