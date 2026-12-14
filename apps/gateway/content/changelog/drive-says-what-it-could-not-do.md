---
title: "Drive tools now say what they could not read, which account they searched, and when results were cut"
date: "2026-12-14"
tags: ["drive", "gws-mcp", "usage"]
connector: "google-workspace"
---

Three changes so a Google Drive answer no longer hides what it left out.

**A file `drive_read_file` cannot read is now an error.** A PDF, a markdown file, a saved email,
an image, or an Office file Google could not convert used to come back as a success with an error
tucked inside it. The call now fails, names the file's type, and says what to use instead:
`file_download_link` with a `drive_file` reference gives a link that downloads the file as stored.
A folder points to `drive_search` instead. Such a call does not count against your plan.

**`drive_search` names the account it searched.** The answer now includes `account`, the Google
account the search ran as. When you did not pass `account` and more than one Google account is
connected, it also says so in a sentence: it searched your default, how many other accounts are
connected, and that passing `account` searches another one.

**`drive_search` says when results were cut.** When Drive has more matches than `page_size`
allowed, the answer carries `truncated: true` and `more_results: true`, with a sentence that says
to narrow the query or raise `page_size`, up to 1000.

The message for a response that is too large for one call still states the size limit, and now
gives advice the tool can follow: `docs_get` reads a document in parts with `start_index` and
`end_index`, `slides_get` and `drive_read_file` point to `file_download_link`, and the other tools
name the routes that work for them. See the [Drive docs](/docs/drive).
