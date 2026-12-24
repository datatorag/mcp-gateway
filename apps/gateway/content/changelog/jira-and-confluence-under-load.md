---
title: "Jira and Confluence calls hold up better on busy sites"
date: "2026-12-23"
tags: ["jira", "confluence", "atlassian-mcp"]
---

- **All the comments on a busy page.** `confluence_get_comments` used to stop at the first page of
  comments, and at the first page of replies to each one, without saying so. It now reads the pages
  that follow. If a list is too long to read in one call, you get what was read and a note that it
  was cut.
- **A short wait instead of an error.** When Atlassian says too many requests came at once, most reads
  wait the few seconds it asks for and try again. A change is never sent twice: the answer says
  how long Atlassian asked you to wait.
- **Clearer errors.** An error shows Atlassian's own message and no longer repeats the whole request,
  which could hold a search or an email address. A failure on Atlassian's side while attaching a
  file to an issue, or replying to a comment, no longer counts toward your usage.
- **The right space.** `confluence_create_page` and `confluence_list_pages` refuse a space key that
  matches no space, and name the spaces Confluence offered instead.
