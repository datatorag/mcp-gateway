---
title: "Sending into a Gmail thread now replies to a message your recipients received"
date: "2026-12-17"
tags: ["gmail", "gws-mcp"]
connector: "google-workspace"
---

A fix to `gmail_send` with `thread_id`. It used to thread the new message on the thread's newest
message. When that message was a forward, your recipients' mail put the new message in the
forward's conversation instead of the one they had with you, because a forward starts a new
conversation on the recipient's side. The answer still said it had threaded for them.

Now the message goes into the thread for you and replies to a message your recipients received:
the newest message in the thread that is not a forward, was not addressed by its sender to
themselves, and that every recipient (to, cc, and bcc) received. That normally groups it for them
too. A message whose sender is among its own To or Cc is held twice in that sender's mailbox, the
sent copy and the delivered one, and Gmail can put the two in different conversations, so it is
passed over like a forward.

The tool does not report how your recipients' mail filed the message. Their mail decides that, and
the sender cannot see it: when two of a recipient's conversations share the subject and both
reference the original, for example, Gmail on their side picks one. So `threaded_for_recipients`
is `false` on every send, and `threading_note` says so. It names a more specific reason first when
there is one: someone was never on the thread, the thread holds only forwards and messages their
senders addressed to themselves, that message has no Message-ID, or the subject differs. The new
`replied_to` field describes the message yours replied to, with its Gmail `message_id`, its
`from`, and its `date`, and is absent when no reply headers were sent.

`gmail_forward`'s `cc` now notes that an address already in `to` is not listed again in Cc on
delivered copies, because Gmail drops the duplicate. Details are on the
[Gmail docs page](/docs/gmail#sending-into-a-conversation).
