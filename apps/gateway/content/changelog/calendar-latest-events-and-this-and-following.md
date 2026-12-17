---
title: "Calendar lists the latest events first, and deletes this and following occurrences"
date: "2026-12-17"
tags: ["calendar", "gws-mcp"]
connector: "google-workspace"
---

Two additions to the Calendar tools, both opt-in.

**The latest events first.** `calendar_list_events` takes `order_by: "startTimeDesc"`, which lists
the events of a time range from the latest back. Google Calendar itself only lists earliest first,
so the whole range is read, up to 2,500 events, and then turned around. A range holding more than
that is refused with the count it read, so a narrower range can be asked for; the answer is never a
partial list that looks complete. It takes no `page_token`, since the whole range is already read.

**This and following.** `calendar_delete_event` takes `this_and_following: true` with one
occurrence's ID. That occurrence and every later one are deleted, and the earlier ones stay, the way
"This and following events" works in Google Calendar: the series' repeat rule is ended just before
the chosen occurrence. It only ever shortens a series. It is refused, with nothing changed, for a series
ID, an event that does not repeat, a canceled occurrence, a series that already ends before it,
an occurrence with no other before it, a series whose rule cannot be ended safely, and a series
someone changed in the meantime. `send_updates`
decides who is emailed, as on any delete.

Every existing argument works as before. See the [Calendar docs](/docs/calendar).
