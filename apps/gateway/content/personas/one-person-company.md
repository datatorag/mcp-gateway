---
title: "No IT department"
metaTitle: "Google Workspace automation with no admin to ask"
situation: "It's just me. Work and personal live in the same inbox, and nobody administers my account but me."
menuLine: "One person, one inbox, no admin"
marks: ["gmail"]
order: 1
skills:
  - inbox-triage
  - week-ahead
  - morning-brief
  - weekly-capture
  - google-doc-format
  - gmail-attachments-to-drive
  - edit-a-doc-in-place
  - document-to-deck
faqs:
  - q: Do I need a Google Workspace admin to approve this?
    a: >-
      No, and that is what this page is about. An ordinary personal Google account
      connects exactly like a Workspace one: you click Connect, you approve the
      scopes yourself, and you are done, because the account you are approving is
      the account you own. There is no domain to verify and nobody above you to
      ask.
  - q: Does it work with a plain gmail.com address?
    a: >-
      Yes. DataToRAG does not require a Workspace domain, and a personal Google
      account is connected and used the same way as a work one. The skills on this
      page were written against exactly that setup.
  - q: What is worth setting up first when it is just me?
    a: >-
      The inbox. Triage is the one that pays off on the first day, and the week
      ahead and morning brief run on the same two connections, so connecting Gmail
      and Calendar once covers most of what is listed here. The [setup
      guide](/docs/getting-started) is the two minute version.
  - q: Will it send mail or change my files without asking?
    a: >-
      Not in a conversation with the dashboard Agent, where every write is
      shown to you and waits for a yes. A skill you start with Run does not
      stop to ask before it works on things like your drafts, labels,
      documents, and tasks, because clicking Run is the approval, and it waits
      for your approval before an email to an address that is not yours, a
      calendar invitation, a file share, a post, or a comment. In your own client,
      the client decides whether to ask before each call. These skills are
      narrow on purpose. Inbox triage labels the noise, marks it read,
      and sends exactly one message, addressed to you, and nothing else: it never
      replies, forwards, deletes or archives, and it never mails anyone but you.
---

Most tooling in this space assumes there is someone above you: an admin who
approves the app, a domain to verify, a plan to be on. If you are the whole
company, that is a wall before the first useful minute.

An ordinary personal Google account connects here exactly like a Workspace
one. You click Connect, you approve the scopes yourself, and you are done,
because the account you are approving is the account you own.

The skills below are the ones that pay off fastest when nobody else is going
to do the work: the inbox, the week, and the documents you keep meaning to
tidy.
