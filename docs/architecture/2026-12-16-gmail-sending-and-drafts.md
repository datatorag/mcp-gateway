# Gmail sending and drafts: recipients, threads, reply drafts, and merge

Status: built. The second of three changes that bring the Gmail tools level with what a native
Gmail connector offers. This one covers `gmail_reply`, `gmail_forward`, `gmail_send`,
`gmail_create_draft`, and `gmail_update_draft`. The first covered search and reading; the smaller
items follow.

## The rules

- **An existing caller is never broken.** Every parameter keeps its name and meaning, every answer
  key its name, type, and place, and a call that works today returns at least what it returns
  today. New behavior is a parameter that asks for it. The old calls are pinned by a test against
  the old code's own output, captured before the change: the requests each tool sends Google,
  carrying the raw MIME byte for byte (the random multipart boundary aside), and the answers. The
  one addition an old call's answer gets is the To a forward went to, after the old keys.
- **A caller-given recipient is a recipient the caller wrote.** A reply's `to` and `cc` replace
  the fields worked out from the original, and `bcc` adds blind copies. A field not given is worked
  out exactly as before. So the only addresses a reply can carry that the caller did not write are
  the worked-out ones, for a field it left out, under the rules that already held.
- **What is checked is what is sent.** Given recipients are read with the same parser as the
  original's headers, and the header is written from what was read. An entry that does not read as
  one address is refused, and so is an empty `to`, so a reply never reaches fewer people than the
  caller wrote. `expected_to` compares against everyone the reply reaches, To, Cc, and Bcc, by the
  same exact rule as before. It stays optional.
- **A reply draft and a reply cannot drift.** A reply draft is addressed, titled, threaded, and
  quoted by the same functions `gmail_reply` uses. It takes no subject of its own.
- **Joining a thread names the thread and says whether recipients see it.** `gmail_send` with a
  thread id reads the thread's newest message and sends with its thread and threading headers.
  Recipients' mail also matches the subject, so a different subject is reported, not refused, and
  the recipients are still exactly the caller's.
- **Replace stays the default.** `gmail_update_draft` replaces the whole draft unless the caller
  asks for `merge`. In a merge, everything not given is kept: headers, body, threading, thread, and
  files, inline images included. An empty `cc` or `bcc` clears it; `to` and `subject` cannot be
  emptied. A body given replaces the whole body; with none, the stored body goes back unchanged and
  no signature is added. `attachments` replaces the files, and an empty list removes them.
- **A field that became conditional keeps its old refusal.** Where `to` and `subject` stopped being
  required in a schema (a reply draft, a merge), a call made the old way without them is refused in
  the words the gateway refused it in before, its Required list and "Nothing was sent." included,
  pinned against the old gateway's own output.
- **Nothing new sends without the gate.** No tool was added. Each changed tool keeps its name, its
  annotation, and its classification as a write, and the dashboard agent's approval gate is by
  name, so every new parameter passes through the gate its tool already had.
- **The test runner's send guard reads every new addressing field.** Every argument of a mail tool
  is on the guard's list for that tool, the lists equal what the plugin serves, and an argument
  with no rule is refused. A reply's given recipients, a forward's recipients, a send into a thread
  (only a thread whose every message the run sent), a reply draft (checked as a reply), and a merge
  (checked on the stored draft with the call's fields over it) each have a rule, and each refusal
  was seen failing before its rule existed.
- **Descriptions describe.** The five tools are under the rule that a description says what a tool
  does, takes, and returns, and does not instruct its caller.

## What each tool takes

| Tool | New, all optional |
|------|-------------------|
| `gmail_reply` | `to`, `cc`, `bcc` |
| `gmail_forward` | `cc`, `bcc` (and `to` described as one or more addresses) |
| `gmail_send` | `thread_id` |
| `gmail_create_draft` | `reply_to_message_id`, `reply_all` |
| `gmail_update_draft` | `merge` |

## Order against the registry

The gateway refuses an argument its registry row does not list. Until the five rows above are
updated, the new parameters are refused at the gateway and every old call works as before. The
rows of `gmail_search` and `gmail_list` change too: an empty `page_token` is now read as no page
token, and their description says so. The rows are updated by the usual generated pair after the
image ships.
