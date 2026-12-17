# Calendar event writes: the fields, the checks, and the runner's rules

Status: PR 1 built (the event fields, HH:mm working hours, the runner's guard rules, and the
compatibility tests). PR 2 built (a descending list order and "this and following" on delete).

`calendar_create_event` and `calendar_update_event` take what an agent needs to say about an event:
all-day, a repeat rule, optional guests, rooms, guest-list edits, Meet links, reminders, color,
visibility, availability, guests' permissions, and Drive attachments. This note holds the rules
the change follows. The request building is `plugins/gws-mcp/src/tools/calendar-event.ts`; the
runner's rules are the calendar branch of `apps/gateway/src/gateway/tests/send-guard.ts`.

## Never break an existing caller

- Every existing parameter keeps its name and meaning, and every answer key its name and type.
- A call that works today returns at least what it returns today. New behavior is additive.
- `calendar-compat.test.ts` pins the request and the answer of create, update, list, and delete
  calls made with the old parameters. Two changes to an old update call are ruled and pinned there by name: a
  timed `start` or `end` also sends `"date": null`, and a replaced guest list carries the recorded
  response and optional flag of a guest who stays. Neither changes what the call does to an event
  beyond that.
- **The carry is best effort, so an old call never does worse than before.** If the read that
  carries the replies fails for any reason, the old request goes out unchanged. If the patch that
  carries them is refused with a 400 or 403, it is sent once more exactly as before; a 401 or 404 is
  not retried, and neither is the old-shape request itself. Either way the answer gains one key,
  `replies_not_kept`, with the reason. The normal path adds nothing. A read that a new parameter
  also needs is not best effort and fails as any read does.
- The existing runner cases pass unedited.

## Parameter shape

- **Flat.** One top-level name per idea. The gateway's argument check and the runner's guard both
  read top-level names, so a nested group would be a path neither checks.
- **All-day is said by the value.** A `start` and `end` written as dates make an all-day event; with
  a time they make a timed event. There is no flag that could contradict the values.
- **Attendee fields are comma-separated strings**, like `attendees`, so one parser and one guard
  rule cover all of them. Display names stay out.
- **`attendees` on update keeps replacing the list.** `add_attendees`, `add_optional_attendees`,
  `add_rooms`, and `remove_attendees` read the list and patch it back changed only where asked, the
  way `calendar_respond_to_event` does. `attendees` with any of them in one call is refused.
- **A list Google did not send whole is never patched back.** The read asks for
  `attendeesOmitted`; when it is true (an account that is not the organizer can be shown only part
  of the list), an add or remove is refused before any write and names the organizer's account. An
  event with no attendees and `attendeesOmitted` false is an empty list.
- **`send_updates` governs every path**, with the default it always had, `"all"`, for adds and
  removes too. Every write goes through `events.insert` or `events.patch` with it.

## Check what Google accepts silently or refuses vaguely

Anything Google would store wrongly, drop without a word, or refuse with an error that names none of
our parameters is checked before the request, and the refusal names the field and ends "Nothing was
sent." That covers:

- `start` and `end` of different kinds, and an all-day `end` on or before its `start`;
- a `time_zone` that is not an IANA zone, and `time_zone` given on update without `start` or `end`;
- a repeating timed event with no time zone (refused in words, never filled in, so a series is never
  pinned to a zone the caller did not choose);
- a recurrence line that is not `RRULE`, `EXRULE`, `RDATE`, or `EXDATE`, and a recurrence on one
  occurrence's id (read with one `events.get`);
- the format of a Meet code or link (whether the meeting exists cannot be checked through Calendar,
  and no description claims it);
- reminder count, method, and minutes;
- each Drive attachment, read with `files.get` before it is attached, which also fills Google's
  title, type, and link. A file the account cannot read is Drive's own not-found answer, led by what
  it stopped, and nothing is created or changed.

What only Google can judge goes to Google, and its refusal comes back as the typed `GwsApiError`
with its status and reason so metering stays right. A 400 `invalid` on a request that carried a
repeat rule is answered naming the rule, keyed on the request and Google's reason, never its words.

Fields Google keeps only when sent a certain way are always sent that way: attachments with
`supportsAttachments`, and a Meet field with `conferenceDataVersion: 1`, each only when present.

## Repeating events

- The id decides the reach: an occurrence's id is that occurrence, a series id is every occurrence.
  `calendar_list_events` returns the series id as `recurring_event_id`.
- Moving a series' start or end discards changes made to single occurrences. The update tool's
  description says so; the call is not refused, because refusing it would break callers who move
  series today.
- **This and following, on delete only.** The Calendar API has no flag for it. `calendar_delete_event`
  with `this_and_following: true` and one occurrence's id reads the occurrence and its series,
  replaces the one RRULE's COUNT or UNTIL with an UNTIL one second before the occurrence's original
  start (the day before, as a date, for an all-day series), keeps every other rule part and line,
  and patches the series with the tool's `send_updates`
  (`plugins/gws-mcp/src/tools/calendar-series.ts`). **The rewrite may only ever shorten**: an
  UNTIL later than where the rule ends now would bring occurrences back for every guest, with mail.
  Refused before the patch: anything but a confirmed occurrence (a cancelled occurrence's id is
  answered 200 with status "cancelled"; an id past the end, or on a day the rule does not hit, is a
  404); a series id; an event that does not repeat; a series that already ends before the cut (an
  UNTIL at or before the new one, or a COUNT used up before it, counted by one bounded
  `events.instances` read with deleted occurrences plus the EXDATEs); a cut with no confirmed
  occurrence before it (one `events.instances` read, `timeMax` the cut, one result, so a DTSTART the
  rule does not hit and deleted earlier occurrences both read right); a series start, UNTIL, RDATE,
  or EXDATE it cannot read; several RRULE lines or none; and an RDATE on or after the occurrence.
  The patch carries `If-Match` with the etag the series was read with (the transport's one
  caller header, `ifMatch`), so a change made meanwhile is a 412, answered in words, and the series
  is left as it was. Measured live: exceptions before the cut (a renamed, a cancelled, and a moved
  occurrence) are kept as they were. Without the flag the delete is the one call it always was.
- **This and following on update stays two calls** (ruled): the series' RRULE given an UNTIL, then
  a new repeating event from the occurrence on, as the `recurrence` description says. A full split
  makes a second event for every guest and needs a rollback when its second half fails.

## Latest first

Google lists only earliest first (`startTimeDesc` is a 400), and reversing one page gives the
latest of the earliest N, not the latest N. So `order_by: "startTimeDesc"` reads the whole window in
ascending pages of 250, up to 2,500 events (10 pages), reverses it, and answers the first
`max_results`. A `page_token` with it is refused, because the answer is the whole window. A window
holding more than 2,500 is refused with the count read (ruled: never a partial list answered as if
whole).

## The runner's send guard

Every calendar write a test case makes passes through `checkSend`. For the four calendar tools that
notify, in order:

1. `send_updates: "none"` is required.
2. An argument the guard has no rule for is refused. Each tool's argument list is held equal to what
   the plugin serves by a test, so a new attendee-shaped field cannot pass unread.
3. Every attendee-carrying argument holds only the reader or the configured sender. The sender is
   allowed on the calendar only.
4. An update or delete names only an event a create in this run answered with, or an occurrence of
   one. A delete with `this_and_following` patches the series, so it names only an occurrence (never
   the series id) of a series this run created.
5. Attachments name only the doc fixture, or the one id that names no file (so a case can show a
   refusal).
6. Reminders are popup only.

`gws_run` stays read-only, so no case changes an event outside these tools.
