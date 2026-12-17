---
title: "Calendar events can be all-day, repeating, and carry Meet links, reminders, and Drive files"
date: "2026-12-16"
tags: ["calendar", "gws-mcp"]
connector: "google-workspace"
---

An agent can now say much more about an event when it creates or changes one.

**All-day events.** A start and end written as dates, such as `2027-02-01` and `2027-02-03`, make
an all-day event. The end is the day after the last day, as in Google Calendar. An existing event
can be changed from timed to all-day, or back.

**Repeating events.** `recurrence` takes the repeat rule, such as
`["RRULE:FREQ=WEEKLY;BYDAY=MO"]` for every Monday, and `time_zone` keeps each occurrence at the same
local time across daylight saving changes. A repeating timed event needs `time_zone`, and is refused
in words without it. An update or delete reaches one occurrence by its own ID and the whole series
by the series ID, which `calendar_list_events` now returns as `recurring_event_id`.

**Guests without replacing the list.** `optional_attendees` and `rooms` add optional guests and
bookable rooms. On an update, `add_attendees`, `add_optional_attendees`, `add_rooms`, and
`remove_attendees` change the guest list without touching anyone else.

**Meet links, reminders, and more.** An update can add a Google Meet link, and `meet_url` puts an
existing Meet link on an event. Events also take reminders, a color, visibility, busy or free, and
guests' permissions.

**Drive files.** `attachments` attaches Drive files by ID or link. Each file is read first, and a
file the account cannot read is refused before anything is created. Attaching a file does not share
it.

**Time zones on the list.** `calendar_list_events` takes `time_zone` and writes its times in that
zone. `calendar_suggest_time` takes working hours as `HH:mm`, such as `"09:30"`, as well as whole
hours.

**A fix to the guest list replace.** `attendees` on an update still replaces the whole guest list.
Until now, a guest who stayed on the list lost their answer (accepted, declined, or tentative) and
their optional flag. They now keep both.

Every existing argument works as before. See the [Calendar docs](/docs/calendar).
