---
title: "Calendar"
searchTitle: "Google Calendar MCP Server: Events and Free/Busy | DataToRAG"
description: "Google Calendar tools in the DataToRAG MCP server: all-day and repeating events, guests, Meet links, free/busy, suggested times, and invitation replies."
order: 2
section: "connectors"
connector: "google-workspace"
faqs:
  - q: Can DataToRAG check when several people are free?
    a: >-
      Yes. The Calendar free/busy tool checks free and busy status for one or
      more people across a time range, which is what makes finding a slot across
      several calendars a single request.
  - q: Can it search my calendar, or only list a date range?
    a: >-
      Both. The Calendar list tool takes an optional free-text query that matches
      an event's title, description, location and attendees, applied within the
      date range you give it.
  - q: Why does an event come back without the full attendee list?
    a: >-
      Because the Calendar listing is compact by default. It returns an attendee
      count and your own response status, and includes the full roster only on
      meetings of ten or fewer, alongside plain-text descriptions, join links, a
      recurring flag and attachments. Asking for the full payload returns the raw
      Google response instead.
  - q: Can it make all-day and repeating events?
    a: >-
      Yes. A start and end written as dates make an all-day event, and the end
      is the day after the last day, as in Google Calendar. A repeat rule such
      as every Monday goes in recurrence, with a time zone so each occurrence
      keeps its local time. An update or delete reaches one occurrence by its
      own ID and the whole series by the series ID.
  - q: Can it add one guest without resending the whole list?
    a: >-
      Yes. On an update, add_attendees, add_optional_attendees, add_rooms, and
      remove_attendees change the guest list without touching anyone else.
      attendees still replaces the whole list, and a guest who stays keeps
      their answer and optional flag.
  - q: Are event descriptions returned as HTML?
    a: >-
      No, as plain text. The Calendar tools convert an event's description to
      plain text by default, and the full payload option keeps the original HTML
      if you need it.
---

DataToRAG is an MCP server whose Google Calendar tools let an agent manage your calendar: viewing your schedule, creating events, and checking availability.

## Google Calendar tools

| Tool | Description |
|------|-------------|
| `calendar_list_events` | List events in a date range, or search them with `query` (free-text, matches title, description, location and attendees, within the date range). Compact by default (plain-text descriptions cut at 500 characters unless you raise `max_description_chars`, attendee count + your response status, full roster on meetings of 10 or fewer, join links, recurring flag with the series ID as `recurring_event_id`, attachments; `full: true` for the raw payload). `time_zone` writes the times in another zone, such as `Asia/Tokyo`. A listing with more events than `max_results` carries a `nextPageToken`; pass it back as `page_token` to read the next page. For what changed since a time, `updated_min` keeps only events changed after it (Google refuses a time too far back), `show_deleted: true` includes canceled events with `status: "cancelled"`, and `order_by: "updated"` orders by last change instead of start time. `order_by: "startTimeDesc"` lists the latest events of the range first: it reads the whole range, up to 2,500 events, so it takes no `page_token`, and a range holding more is refused with the count it read, never answered in part |
| `calendar_get_event` | Get full details of a specific event, with the description converted to plain text (`full: true` keeps the original HTML) |
| `calendar_create_event` | Create a new event with attendees, location and description. A `start` and `end` written as dates (`2027-02-01`) make an all-day event, whose end is the day after the last day. `recurrence` makes it repeat (`["RRULE:FREQ=WEEKLY;BYDAY=MO"]` for every Monday); a repeating timed event needs `time_zone`, such as `America/Los_Angeles`. `optional_attendees` and `rooms` add optional guests and bookable rooms. `add_meet: true` adds a new Google Meet link and `meet_url` an existing one. `reminders` (popup or email, up to 5), `color_id`, `visibility`, `availability` (busy or free), and the three guest permissions set the rest. `attachments` attaches up to 25 Drive files by ID or link; each is read first, and one the account cannot read is refused with nothing created. Attaching does not share the file. `calendar_id` picks a calendar other than your primary one; guests are emailed unless `send_updates` says otherwise |
| `calendar_update_event` | Update an existing event. Only the fields you pass change, and it takes the same fields as create. `attendees` replaces the whole guest list, and a guest who stays keeps their answer and optional flag (if the list cannot be read first, or Google refuses the answers, the list is sent without them and `replies_not_kept` says why); `add_attendees`, `add_optional_attendees`, `add_rooms`, and `remove_attendees` change the list without touching anyone else (an address that was not on the event comes back in `not_on_event`). Those four are refused when Google shows the account only part of the guest list, as it can for an account that is not the organizer. `add_attachments` and `remove_attachments` change the attached files. An event changes between timed and all-day when `start` and `end` are both given in the other form. Changing an event between timed and all-day makes Google copy the calendar's default reminders onto the event. For a repeating event, an occurrence's ID changes that occurrence and the series ID changes all of them; moving a series' start or end discards changes made to single occurrences. `recurrence` is changed on the series ID only. Guests are emailed unless `send_updates` says otherwise, including for adds and removes |
| `calendar_delete_event` | Delete an event. For a repeating event, a series ID deletes every occurrence and an occurrence's ID deletes that occurrence only. `this_and_following: true` with an occurrence's ID deletes that occurrence and every later one, and earlier ones stay: the series' repeat rule is ended just before it. It is refused, with nothing changed, for a series ID, an event that does not repeat, a canceled occurrence, a series that already ends before the occurrence, an occurrence with no other before it, a series whose rule cannot be ended safely (several repeat rules, or an extra date on or after the occurrence), and a series someone changed while the delete was being made. Guests are emailed unless `send_updates` says otherwise |
| `calendar_freebusy` | Check free/busy status for one or more people in a time range |
| `calendar_suggest_time` | Suggest free slots of a given length for you and the attendees you name, within a window of up to 31 days, inside working hours in one time zone (the primary calendar's unless you give one). Working hours are whole hours or `HH:mm`, such as `"09:30"`. Slots start on the quarter hour and weekends are left out unless `include_weekends` is true. The answer says whose calendars were checked and whose could not be |
| `calendar_respond_to_event` | Answer an invitation with accepted, declined or tentative, with an optional comment. Only your own response changes; the organizer is notified unless `send_updates` says otherwise |
| `calendar_list_calendars` | List the calendars on the account: ID, name, whether it is the primary one, your access role and its time zone. The ID feeds the other Calendar tools |

## Scopes the Google Calendar tools need

- `https://www.googleapis.com/auth/calendar`

## Using Google Calendar on more than one account

Every tool on this page takes an optional `account` argument: the email address
of the connected Google account to act on. Omit it and the default account is
used. Connect a personal and a work account and your agent can read from
one and write to the other in the same turn, without you switching profiles.

## Example prompts for Google Calendar

- "What's on my calendar for tomorrow?"
- "Schedule a 30-minute 1:1 with alex@company.com next Tuesday afternoon"
- "Put a weekly team sync on Mondays at 10am Pacific with a Meet link and a 10-minute reminder"
- "Block February 1 to 2 as an all-day offsite, marked free"
- "Add jordan@company.com to Thursday's planning meeting without changing anyone else"
- "Check when both Sarah and Mike are free this week for a team sync"
- "Move my Friday standup to Thursday at the same time"
- "Cancel all meetings on Friday and send a note that I'm out sick"
