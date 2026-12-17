---
title: "Sending into a Gmail thread now joins the conversation your recipients have"
date: "2026-12-17"
tags: ["gmail", "gws-mcp"]
connector: "google-workspace"
---

A fix to `gmail_send` with `thread_id`. It used to thread the new message on the thread's newest
message. When that message was a forward, your recipients' mail put the new message in the
forward's conversation instead of the one they had with you, because a forward starts a new
conversation on the recipient's side. The answer still said it had threaded for them.

Now it threads on the newest message in the thread that is not a forward and that every
recipient (to, cc, and bcc) received. When there is no such message, because someone was never on
the thread, the thread holds only forwards, that message has no Message-ID, or the subject
differs, the message still goes into the thread in your mailbox, `threaded_for_recipients` is
`false`, and `threading_note` says why in one line.

`gmail_forward`'s `cc` now notes that an address already in `to` is not listed again in Cc on
delivered copies, because Gmail drops the duplicate. Details are on the
[Gmail docs page](/docs/gmail#sending-into-a-conversation).
