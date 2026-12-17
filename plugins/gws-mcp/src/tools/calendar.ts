import type { GwsClient } from "../gws-client.js";
import { CREATE, MUTATE, READ, ToolDef } from "./annotations.js";
import {
  jsonResponse,
  deleteResponse,
  stripHtml,
  truncate,
} from "./response.js";
import { requireNonBlank } from "./validate.js";
import { freeSlots, isTimeZone, localLabel } from "./calendar-slots.js";
import { checkTimeZoneArg, createEvent, updateEvent } from "./calendar-event.js";
import { deleteThisAndFollowing } from "./calendar-series.js";

interface RawAttendee {
  email?: string;
  self?: boolean;
  responseStatus?: string;
  optional?: boolean;
  resource?: boolean;
}

interface RawEvent {
  id?: string;
  summary?: string;
  status?: string;
  description?: string;
  location?: string;
  start?: unknown;
  end?: unknown;
  organizer?: { email?: string };
  attendees?: RawAttendee[];
  hangoutLink?: string;
  conferenceData?: {
    entryPoints?: { entryPointType?: string; uri?: string }[];
  };
  recurringEventId?: string;
  attachments?: { title?: string; fileUrl?: string }[];
  eventType?: string;
}

/** How many (non-resource) attendees a meeting can have before the compact
 * view collapses the roster to a count. Small meetings keep who's in them —
 * for a 1:1, the other party IS the information. */
const COMPACT_ROSTER_MAX = 10;

/** Bound on raw description size fed to the tag-stripper, so its regex
 * passes stay O(cap) on pathological multi-KB HTML blobs instead of
 * scanning the whole thing only to throw 99% away at truncation. */
const STRIP_INPUT_CAP = 10_000;

/** Calendar descriptions are free-form: plain text from humans, HTML from
 * Zoom/marketing/scheduling tools. Only run the tag-stripper when the text
 * actually looks like markup, so "a < b" in a human note survives. */
function descriptionText(description: string, maxChars: number): string {
  const capped =
    description.length > STRIP_INPUT_CAP
      ? // Drop any partial tag the cut leaves dangling, so the tag-strip
        // regex (which needs a closing ">") doesn't leak it as text.
        description.slice(0, STRIP_INPUT_CAP).replace(/<[^>]*$/, "")
      : description;
  const text = /<\/?[a-z][^>]*>/i.test(capped)
    ? stripHtml(capped)
    : capped.trim();
  return truncate(text, maxChars);
}

/** Compact per-event shape for the default calendar_list_events view.
 * Keeps what agenda/triage consumers use; drops the bloat that blows
 * response limits on busy calendars (full attendee rosters, reminders,
 * conferenceData, htmlLink). Room resources don't count as attendees. */
function compactEvent(event: RawEvent, maxDescriptionChars: number) {
  const out: Record<string, unknown> = {
    id: event.id,
    summary: event.summary,
    start: event.start,
    end: event.end,
  };
  if (event.status && event.status !== "confirmed") out.status = event.status;
  if (event.eventType && event.eventType !== "default") {
    out.event_type = event.eventType;
  }
  if (event.location) out.location = event.location;
  if (event.description && maxDescriptionChars !== 0) {
    const text = descriptionText(event.description, maxDescriptionChars);
    if (text) out.description = text;
  }
  if (event.organizer?.email) out.organizer = event.organizer.email;
  const attendees = (event.attendees ?? []).filter((a) => !a.resource);
  if (attendees.length > 0) {
    out.attendee_count = attendees.length;
    const self = attendees.find((a) => a.self);
    if (self?.responseStatus) out.my_response = self.responseStatus;
    if (attendees.length <= COMPACT_ROSTER_MAX) {
      out.attendees = attendees.map((a) => ({
        email: a.email,
        ...(a.responseStatus && a.responseStatus !== "needsAction"
          ? { response: a.responseStatus }
          : {}),
        ...(a.optional ? { optional: true } : {}),
      }));
    }
  }
  // Join link: Meet lives in hangoutLink; Zoom/Webex/etc. scheduled via
  // conference add-ons only appear in conferenceData entry points.
  const joinLink =
    event.hangoutLink ??
    event.conferenceData?.entryPoints?.find(
      (e) => e.entryPointType === "video" && e.uri
    )?.uri;
  if (joinLink) out.join_link = joinLink;
  if (event.recurringEventId) {
    out.recurring = true;
    // SCRUM-531: the series ID, which an update or delete takes to reach
    // every occurrence.
    out.recurring_event_id = event.recurringEventId;
  }
  if (event.attachments && event.attachments.length > 0) {
    out.attachments = event.attachments.map((a) => ({
      title: a.title,
      fileUrl: a.fileUrl,
    }));
  }
  return out;
}

// Shared schema fragments — the same calendar_id block appeared in four
// tools and the send_updates block in three, differing only in which action
// the notification is about.
const calendarIdParam = {
  calendar_id: {
    type: "string",
    description: "Calendar ID (default: \"primary\")",
  },
} as const;

function sendUpdatesParam(action: "invite" | "update" | "cancellation" | "response") {
  return {
    send_updates: {
      type: "string",
      enum: ["all", "externalOnly", "none"],
      description: `Who to send ${action} notifications to (default: "all")`,
    },
  } as const;
}

/** Attendee strings share one shape: comma-separated bare addresses. */
const addressList = (what: string) => ({ type: "string", description: `Comma-separated email addresses ${what}.` }) as const;

const EXAMPLE_ZONE = '"America/Los_Angeles"';

// SCRUM-531: the event fields create and update both take, flat, one
// top-level name per idea, so the gateway's argument check and the runner's
// send guard read each by name.
const eventOptionParams = {
  reminders: {
    type: "array",
    items: {
      type: "object",
      properties: {
        method: { type: "string", enum: ["popup", "email"] },
        minutes: { type: "number" },
      },
      required: ["method", "minutes"],
    },
    description:
      'Reminders for this event, replacing the calendar\'s defaults: up to 5 entries of {"method": "popup" or "email", "minutes": 0 to 40320 before the start}. An email reminder goes to the calendar\'s own account. An empty list means no reminders.',
  },
  use_default_reminders: {
    type: "boolean",
    description: "true puts the calendar's default reminders back. Not given together with reminders.",
  },
  color_id: {
    type: "string",
    enum: ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11"],
    description: 'The event color, "1" to "11", as Google Calendar numbers its event colors.',
  },
  visibility: {
    type: "string",
    enum: ["default", "public", "private", "confidential"],
    description: "Who can see the event's details on a shared calendar: default (the calendar's setting), public, private, or confidential.",
  },
  availability: {
    type: "string",
    enum: ["busy", "free"],
    description: "Whether the event blocks time in free/busy: busy (the default) or free. Sent as Google's transparency.",
  },
  guests_can_modify: {
    type: "boolean",
    description: "Whether guests can change the event (Google's default: false).",
  },
  guests_can_invite_others: {
    type: "boolean",
    description: "Whether guests can invite others (Google's default: true). Google keeps this only on an event that has guests.",
  },
  guests_can_see_other_guests: {
    type: "boolean",
    description: "Whether guests can see the guest list (Google's default: true). Google keeps this only on an event that has guests.",
  },
} as const;

const RECURRENCE_FORM =
  'RFC 5545 lines: RRULE, and optionally EXDATE and RDATE. Weekly on Mondays for ten weeks: ["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10"]. Every weekday until a date: ["RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;UNTIL=20270630T000000Z"].';

const eventWriteTools: ToolDef[] = [
  {
    name: "calendar_create_event",
    description:
      "Creates an event on a Google Calendar. Takes a title, a start, and an end, and optionally guests, optional guests, rooms, a description, a location, a Google Meet link (new or existing), a repeat rule, reminders, a color, visibility, busy or free, guests' permissions, and Drive files to attach. A start and end written as dates (2027-02-01) make an all-day event; with a time they make a timed event. A repeating timed event needs time_zone, so its occurrences keep their local time across daylight saving changes: a weekly meeting is a timed start and end, a time_zone, and recurrence [\"RRULE:FREQ=WEEKLY;BYDAY=MO\"]. Returns the created event as the Calendar API answers it. With send_updates left at its default, every guest is emailed an invitation.",
    inputSchema: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description: "Event title",
        },
        start: {
          type: "string",
          description:
            'When the event starts: an ISO 8601 time ("2027-02-01T10:00:00-08:00", or "2027-02-01T10:00:00" read in time_zone), or a date ("2027-02-01") for an all-day event.',
        },
        end: {
          type: "string",
          description:
            'When the event ends, in the same form as start. For an all-day event this is the day after the last day: a one-day event on 1 February ends "2027-02-02".',
        },
        time_zone: {
          type: "string",
          description: `The IANA time zone the start and end are in, such as ${EXAMPLE_ZONE}. Times written without an offset are read in it, and a repeating event keeps its local time in it. Needed when recurrence is set on a timed event. Not used for all-day events. Default: the offset in start and end, and the calendar's time zone for display.`,
        },
        recurrence: {
          type: "array",
          items: { type: "string" },
          description: `How the event repeats, as ${RECURRENCE_FORM}`,
        },
        attendees: addressList("of guests"),
        optional_attendees: addressList("of optional guests"),
        rooms: addressList("of rooms or other bookable resources, as the organization's directory lists them"),
        description: {
          type: "string",
          description: "Event description or agenda",
        },
        location: {
          type: "string",
          description: "Event location (physical address or room name)",
        },
        add_meet: {
          type: "boolean",
          description: "Attach a new Google Meet link to the event (default: false).",
        },
        meet_url: {
          type: "string",
          description:
            'An existing Google Meet link or meeting code ("abc-defg-hij") to put on this event in place of a new one. Its format is checked; whether the meeting exists is not.',
        },
        ...eventOptionParams,
        attachments: {
          type: "array",
          items: { type: "string" },
          description:
            "Drive files to attach, up to 25, each a file ID or a Drive link. Each file is read before the event is created: a file the account cannot read is refused and nothing is created. Attaching does not share the file; guests open it only with their own access.",
        },
        ...calendarIdParam,
        ...sendUpdatesParam("invite"),
      },
      required: ["summary", "start", "end"],
    },
    annotations: CREATE("Create calendar event"),
  },
  {
    name: "calendar_update_event",
    description:
      "Changes an existing event. Only the fields given are changed. The event ID decides the reach for a repeating event: a series ID (from calendar_get_event, or recurring_event_id in calendar_list_events) changes every occurrence, and an occurrence ID changes that occurrence only. Changing start or end on a series ID moves every occurrence and discards changes made to single occurrences, including deleted ones, which come back. attendees replaces the whole guest list, and a guest who stays keeps their recorded response when the list can be read and Google takes it, with replies_not_kept saying why when not; add_attendees, add_optional_attendees, add_rooms, and remove_attendees change the list without touching anyone else, and are refused when Google shows this account only part of the list, as it can for an account that is not the organizer. Returns the updated event as the Calendar API answers it, plus not_on_event naming any remove_attendees address that was not on the event and not_attached naming any remove_attachments file that was not attached. With send_updates left at its default, guests are emailed: invitations to people added, cancellations to people removed, and an update to the rest.",
    inputSchema: {
      type: "object",
      properties: {
        event_id: {
          type: "string",
          description: "The event to change: an event ID, a series ID, or one occurrence's ID.",
        },
        summary: {
          type: "string",
          description: "New event title",
        },
        start: {
          type: "string",
          description:
            'The new start: an ISO 8601 time, or a date ("2027-02-01") for an all-day event, as on calendar_create_event. A timed event becomes all-day, or the reverse, when start and end are both given in the other form.',
        },
        end: {
          type: "string",
          description: "The new end, in the same form as start. For an all-day event this is the day after the last day.",
        },
        time_zone: {
          type: "string",
          description: `The IANA time zone the new start and end are in, such as ${EXAMPLE_ZONE}. Given with start or end.`,
        },
        recurrence: {
          type: "array",
          items: { type: "string" },
          description: `Replaces the repeat rule, as ${RECURRENCE_FORM} Taken on a series ID or a single event, and refused on one occurrence's ID, where Google ignores it. An empty list stops the event repeating. A timed event with no stored time zone needs time_zone with it. This and following occurrences change in two calls: the series' RRULE given an UNTIL before the chosen occurrence, then a new repeating event from that occurrence on.`,
        },
        attendees: {
          type: "string",
          description:
            "Comma-separated email addresses. Replaces the whole guest list; a guest who stays keeps their recorded response and optional flag when the list can be read beforehand and Google takes them, and the answer's replies_not_kept says why when not. add_attendees and remove_attendees change the list without replacing it.",
        },
        add_attendees: addressList(
          "to add as guests. Guests already there are kept as they are; an address already on the list becomes a required guest and keeps its response"
        ),
        add_optional_attendees: addressList("to add as optional guests, kept the same way as add_attendees"),
        add_rooms: addressList("of rooms or other bookable resources to add"),
        remove_attendees: addressList(
          "of guests or rooms to take off. An address that is not on the event is named in not_on_event and changes nothing"
        ),
        description: {
          type: "string",
          description: "New event description",
        },
        location: {
          type: "string",
          description: "New event location",
        },
        add_meet: {
          type: "boolean",
          description: "Attach a new Google Meet link. An event that already has one keeps it.",
        },
        meet_url: {
          type: "string",
          description:
            'An existing Google Meet link or meeting code ("abc-defg-hij") to put on this event, replacing any conference already on it. Its format is checked; whether the meeting exists is not.',
        },
        ...eventOptionParams,
        add_attachments: {
          type: "array",
          items: { type: "string" },
          description:
            "Drive files to attach, up to 25, each a file ID or a Drive link, read before anything is changed as on calendar_create_event. Files already attached stay.",
        },
        remove_attachments: {
          type: "array",
          items: { type: "string" },
          description: "Attached files to take off, each a file ID or a Drive link. A file that is not attached is named in not_attached.",
        },
        ...calendarIdParam,
        ...sendUpdatesParam("update"),
      },
      required: ["event_id"],
    },
    annotations: MUTATE("Update calendar event"),
  },
];

export const calendarTools: ToolDef[] = [
  {
    name: "calendar_list_events",
    description:
      "List upcoming events from a Google Calendar. By default returns a compact view per event: id, title, start/end, location, plain-text description (HTML stripped, truncated), organizer email, attendee count plus the account's own response status, the full attendee roster when the meeting has 10 or fewer people, a recurring flag with the series ID (recurring_event_id) on each occurrence of a repeating event, attachments, and the video join link (Meet or conference-data providers like Zoom). Only large-meeting rosters, reminders, and raw HTML are dropped; full returns the raw Calendar API payload, or calendar_get_event for one event's complete detail.",
    inputSchema: {
      type: "object",
      properties: {
        calendar_id: {
          type: "string",
          description:
            "Calendar ID (default: \"primary\" for the user's main calendar)",
        },
        time_min: {
          type: "string",
          description:
            "Start of time range (ISO 8601, e.g., \"2024-06-01T00:00:00Z\"). Defaults to now.",
        },
        time_max: {
          type: "string",
          description:
            "End of time range (ISO 8601, e.g., \"2024-06-30T23:59:59Z\"). Defaults to 7 days from now.",
        },
        max_results: {
          type: "number",
          description: "Maximum number of events to return (default: 20)",
        },
        query: {
          type: "string",
          description:
            "Free text matched against titles, descriptions, locations, and guests. A text match, not a search by meaning.",
        },
        page_token: {
          type: "string",
          description:
            "The nextPageToken from an earlier call with the same calendar, time range and query, to read the page of events after it.",
        },
        updated_min: {
          type: "string",
          description:
            "Only events changed at or after this time (RFC 3339, e.g. \"2024-06-01T00:00:00Z\"), for reading what changed since an earlier call. The time range still applies. Google refuses a time too far in the past (410 updatedMinTooLongAgo), and then a full read is the way back. Optional.",
        },
        show_deleted: {
          type: "boolean",
          description:
            "When true, cancelled and deleted events are included, each with status \"cancelled\". Defaults to false.",
        },
        order_by: {
          type: "string",
          enum: ["startTime", "startTimeDesc", "updated"],
          description:
            "\"startTime\" (default) orders events by when they start, earliest to latest; \"startTimeDesc\" from latest to earliest; \"updated\" orders them by when they were last changed. startTimeDesc reads the whole time range, up to 2,500 events, so it takes no page_token and its answer has no nextPageToken; a range holding more is refused rather than answered in part.",
        },
        full: {
          type: "boolean",
          description:
            "Returns the raw Calendar API response in place of the compact view: full attendee rosters, reminders, conferenceData, htmlLink, and original (often HTML) descriptions. On busy calendars this can be very large, and the default compact view is smaller.",
        },
        time_zone: {
          type: "string",
          description:
            'The IANA time zone answers are written in, such as "Asia/Tokyo": each time carries that zone\'s offset, and all-day events keep their dates. Sent as Google\'s timeZone. The answer\'s timeZone stays the calendar\'s own. Default: the calendar\'s time zone.',
        },
        max_description_chars: {
          type: "number",
          description:
            "In the compact view, truncate each event's plain-text description to this many characters (default: 500; adds a truncation marker). Set to 0 to omit descriptions entirely. Ignored when full is true.",
        },
      },
      required: [],
    },
    annotations: READ("List calendar events"),
  },
  {
    name: "calendar_get_event",
    description:
      "Get details of a specific calendar event by its event ID. Returns the full event (all attendees, reminders, conference data), with the description converted to plain text; use full for the original (often HTML) description.",
    inputSchema: {
      type: "object",
      properties: {
        event_id: {
          type: "string",
          description: "The calendar event ID",
        },
        ...calendarIdParam,
        full: {
          type: "boolean",
          description:
            "Keep the description exactly as stored (often multi-KB HTML from Zoom/scheduling tools) instead of converting it to plain text.",
        },
      },
      required: ["event_id"],
    },
    annotations: READ("Get calendar event"),
  },
  ...eventWriteTools,
  {
    name: "calendar_delete_event",
    description:
      "Delete a calendar event by its event ID. For a repeating event, a series ID deletes every occurrence and one occurrence's ID deletes that occurrence only. With this_and_following, one occurrence's ID deletes that occurrence and every later one: the series' repeat rule is ended one second before it, other rule parts kept, and earlier occurrences stay. Returns a confirmation, and with this_and_following the series ID, the original start of the earliest deleted occurrence, and the series' repeat rule as Google stored it.",
    inputSchema: {
      type: "object",
      properties: {
        event_id: {
          type: "string",
          description: "The calendar event ID to delete",
        },
        this_and_following: {
          type: "boolean",
          description:
            "true deletes this occurrence and every later one of its series (default: false). Takes one occurrence's ID. Refused for a series ID, an event that does not repeat, an occurrence that is not confirmed, a series that already ends before the occurrence, an occurrence with no confirmed one before it, a series whose rule cannot be ended safely (several RRULE lines, or an RDATE on or after the occurrence), and a series changed since it was read; each refusal changes nothing.",
        },
        ...calendarIdParam,
        ...sendUpdatesParam("cancellation"),
      },
      required: ["event_id"],
    },
    annotations: MUTATE("Delete calendar event"),
  },
  {
    name: "calendar_freebusy",
    description:
      "Check availability (free/busy) for one or more people over a time range. Useful for finding open slots to schedule meetings.",
    inputSchema: {
      type: "object",
      properties: {
        time_min: {
          type: "string",
          description: "Start of the time range to check (ISO 8601)",
        },
        time_max: {
          type: "string",
          description: "End of the time range to check (ISO 8601)",
        },
        emails: {
          type: "string",
          description:
            "Comma-separated email addresses to check availability for",
        },
      },
      required: ["time_min", "time_max", "emails"],
    },
    annotations: READ("Check calendar availability"),
  },
  {
    name: "calendar_respond_to_event",
    description:
      "Answers an invitation on the connected account's calendar: accepted, declined or tentative, with an optional note to the organizer. Takes the event ID and the response. The account has to be on the event's guest list; an event it is not invited to is refused with a message saying so. Returns the event ID, its title, the response now recorded and the note. With send_updates left at its default the organizer is told, as when a person answers in Google Calendar.",
    inputSchema: {
      type: "object",
      properties: {
        event_id: {
          type: "string",
          description: "The ID of the event to answer, as calendar_list_events and calendar_get_event return it.",
        },
        response: {
          type: "string",
          enum: ["accepted", "declined", "tentative"],
          description: "The answer to record: accepted, declined or tentative.",
        },
        comment: {
          type: "string",
          description: "An optional note to the organizer, shown beside the answer.",
        },
        ...calendarIdParam,
        ...sendUpdatesParam("response"),
      },
      required: ["event_id", "response"],
    },
    annotations: MUTATE("Answer a calendar invitation"),
  },
  {
    name: "calendar_list_calendars",
    description:
      "Lists the calendars on the connected account's calendar list: its own, shared ones it has added, and subscribed ones such as holidays. Returns one compact entry per calendar: its ID, title, whether it is the primary calendar, the account's access role (owner, writer, reader or freeBusyReader) and its time zone, plus a page token when more remain. The ID is what calendar_list_events and the other calendar tools take as calendar_id.",
    inputSchema: {
      type: "object",
      properties: {
        max_results: {
          type: "number",
          description: "The most calendars to return in one page (default: 50, at most 250).",
        },
        page_token: {
          type: "string",
          description: "The nextPageToken from an earlier call, to read the page after it.",
        },
      },
      required: [],
    },
    annotations: READ("List calendars"),
  },
  {
    name: "calendar_suggest_time",
    description:
      `Suggests meeting times when everyone named is free. Takes the attendees' addresses, a duration and a time range, and reads their free/busy along with the connected account's own. Returns candidate start and end times inside working hours, in order of time, each as an ISO time and as a local time in the time zone used. Working hours, whole hours or HH:mm, default to 9 to 17 in the account's primary calendar time zone, and weekends are skipped unless include_weekends is true. Starts fall on the quarter hour. An attendee whose free/busy cannot be read (another organization that does not share it, or a misspelled address) is listed under could_not_check, and the suggestions then leave that person out. The range can span at most 31 days. Nothing is booked; calendar_create_event books a chosen slot.`,
    inputSchema: {
      type: "object",
      properties: {
        attendees: {
          type: "string",
          description: "Comma-separated email addresses of the people to find a time for.",
        },
        duration_minutes: {
          type: "number",
          description: "How long the meeting is, in minutes (5 to 480).",
        },
        time_min: {
          type: "string",
          description: "Start of the range to search (ISO 8601).",
        },
        time_max: {
          type: "string",
          description: "End of the range to search (ISO 8601), at most 31 days after time_min.",
        },
        time_zone: {
          type: "string",
          description:
            'The IANA time zone working hours are read in, such as "Europe/London" (default: the primary calendar\'s time zone).',
        },
        working_hours_start: {
          type: ["number", "string"],
          description: 'When the working day starts: a whole hour from 0 to 23, or a time written HH:mm such as "09:30" (default: 9).',
        },
        working_hours_end: {
          type: ["number", "string"],
          description: 'When the working day ends: a whole hour from 1 to 24, or a time written HH:mm such as "17:30", up to "24:00" (default: 17).',
        },
        include_weekends: {
          type: "boolean",
          description: "Whether Saturdays and Sundays can be suggested (default: false).",
        },
        include_self: {
          type: "boolean",
          description: "Whether the connected account's own calendar counts as busy time (default: true).",
        },
        max_suggestions: {
          type: "number",
          description: "The most slots to return (default: 5, at most 20).",
        },
      },
      required: ["attendees", "duration_minutes", "time_min", "time_max"],
    },
    annotations: READ("Suggest a meeting time"),
  },
];

export async function handleCalendar(
  client: GwsClient,
  toolName: string,
  args: Record<string, unknown>
) {
  const calendarId = (args.calendar_id as string) || "primary";

  switch (toolName) {
    case "calendar_list_events": {
      const nowMs = Date.now();
      const params: Record<string, unknown> = {
        calendarId,
        timeMin: (args.time_min as string) || new Date(nowMs).toISOString(),
        timeMax:
          (args.time_max as string) ||
          new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
        maxResults: (args.max_results as number) || 20,
        singleEvents: true,
        orderBy: "startTime",
      };
      if (args.query) params.q = args.query;
      // SCRUM-474: the change-feed parameters, each sent only when given.
      // singleEvents stays true, which orderBy startTime requires.
      const descending = args.order_by === "startTimeDesc";
      if (args.order_by !== undefined && !descending) {
        if (args.order_by !== "startTime" && args.order_by !== "updated") {
          throw new Error(`calendar_list_events: order_by must be "startTime" or "updated", or "startTimeDesc" for latest to earliest.`);
        }
        params.orderBy = args.order_by;
      }
      if (descending && args.page_token) {
        throw new Error(
          "calendar_list_events: startTimeDesc reads the whole window, so it takes no page_token; a narrower time_min and time_max reads less."
        );
      }
      if (args.updated_min) params.updatedMin = args.updated_min;
      if (typeof args.show_deleted === "boolean") params.showDeleted = args.show_deleted;
      // The compact view has always handed back a nextPageToken; this is the
      // argument that takes it (SCRUM-419).
      if (args.page_token) params.pageToken = args.page_token;
      // SCRUM-531: answers written in the zone asked for.
      const timeZone = checkTimeZoneArg("calendar_list_events", args.time_zone);
      if (timeZone) params.timeZone = timeZone;

      const data = (
        descending
          ? await listLatestFirst(client, params, params.maxResults as number)
          : (await client.api("calendar", "events", "list", { params })).data
      ) as {
        summary?: string;
        timeZone?: string;
        nextPageToken?: string;
        items?: RawEvent[];
      };
      if (args.full) return jsonResponse(data);

      const maxDescriptionChars =
        (args.max_description_chars as number | undefined) ?? 500;
      const compact: Record<string, unknown> = {
        calendar: data.summary,
        timeZone: data.timeZone,
        events: (data.items ?? []).map((e) =>
          compactEvent(e, maxDescriptionChars)
        ),
      };
      if (data.nextPageToken) compact.nextPageToken = data.nextPageToken;
      return jsonResponse(compact);
    }

    case "calendar_get_event": {
      const result = await client.api("calendar", "events", "get", {
        params: { calendarId, eventId: args.event_id },
      });
      const event = result.data as RawEvent;
      if (!args.full && event?.description) {
        // Single-event detail keeps everything else raw; only the
        // description gets the HTML→text treatment (untruncated).
        event.description = descriptionText(event.description, Infinity);
      }
      return jsonResponse(event);
    }

    case "calendar_create_event":
      return jsonResponse(await createEvent(client, calendarId, args));

    case "calendar_update_event":
      return jsonResponse(await updateEvent(client, calendarId, args));

    case "calendar_delete_event": {
      // Opt-in: without this_and_following: true the delete is the one call
      // it always was (calendar-compat.test.ts).
      if (args.this_and_following === true) {
        return jsonResponse(await deleteThisAndFollowing(client, calendarId, args));
      }
      await client.api("calendar", "events", "delete", {
        params: {
          calendarId,
          eventId: args.event_id,
          sendUpdates: (args.send_updates as string) || "all",
        },
      });
      return deleteResponse("Event");
    }

    case "calendar_freebusy": {
      const items = (args.emails as string)
        .split(",")
        .map((e) => ({ id: e.trim() }));

      const result = await client.api("calendar", "freebusy", "query", {
        jsonBody: {
          timeMin: args.time_min,
          timeMax: args.time_max,
          items,
        },
      });
      return jsonResponse(result.data);
    }

    case "calendar_respond_to_event":
      return respondToEvent(client, calendarId, args);

    case "calendar_list_calendars": {
      const params: Record<string, unknown> = {
        maxResults: Math.min(Math.max(1, Math.floor(Number(args.max_results) || 50)), 250),
        // The five facts a caller needs, and nothing else: an entry in full
        // carries colors, notification settings and conference properties,
        // which made this answer too large to be worth it (SCRUM-419).
        fields: "items(id,summary,primary,accessRole,timeZone),nextPageToken",
      };
      if (args.page_token) params.pageToken = args.page_token;
      const result = await client.api("calendar", "calendarList", "list", { params });
      const data = (result.data ?? {}) as {
        items?: { id?: string; summary?: string; primary?: boolean; accessRole?: string; timeZone?: string }[];
        nextPageToken?: string;
      };
      const calendars = (Array.isArray(data.items) ? data.items : []).map((c) => ({
        id: c.id,
        summary: c.summary,
        primary: c.primary === true,
        access_role: c.accessRole,
        time_zone: c.timeZone,
      }));
      return jsonResponse({
        count: calendars.length,
        calendars,
        ...(data.nextPageToken ? { nextPageToken: data.nextPageToken } : {}),
      });
    }

    case "calendar_suggest_time":
      return suggestTime(client, args);

    default:
      throw new Error(`Unknown Calendar tool: ${toolName}`);
  }
}

/** Pages read for order_by startTimeDesc, and the events in each. */
const DESC_PAGE_SIZE = 250;
const DESC_MAX_PAGES = 10;

/**
 * order_by "startTimeDesc" (SCRUM-531, PR 2). Google has only ascending
 * orders (startTimeDesc is a 400 invalidParameter, measured live), and
 * reversing one page gives the latest of the earliest N, not the latest N.
 * So the whole window is read in ascending pages of 250, up to 2,500 events,
 * reversed, and cut to max_results. A window holding more is refused, never
 * answered in part (ruled). The answer is Google's first page with the
 * items replaced and no nextPageToken, so the compact and full views read it
 * as they read any page.
 */
async function listLatestFirst(client: GwsClient, params: Record<string, unknown>, maxResults: number) {
  const items: unknown[] = [];
  let first: Record<string, unknown> | undefined;
  let pageToken: string | undefined;
  for (let page = 0; page < DESC_MAX_PAGES; page++) {
    const pageParams = { ...params, maxResults: DESC_PAGE_SIZE, ...(pageToken ? { pageToken } : {}) };
    const data = ((await client.api("calendar", "events", "list", { params: pageParams })).data ?? {}) as Record<string, unknown>;
    first ??= data;
    if (Array.isArray(data.items)) items.push(...data.items);
    pageToken = typeof data.nextPageToken === "string" && data.nextPageToken !== "" ? data.nextPageToken : undefined;
    if (!pageToken) {
      const { nextPageToken: _token, ...rest } = first;
      return { ...rest, items: items.reverse().slice(0, maxResults) };
    }
  }
  throw new Error(
    `calendar_list_events: startTimeDesc read ${items.length.toLocaleString("en-US")} events in this window and more remain, so the latest ones are not known; it reads at most ${(DESC_PAGE_SIZE * DESC_MAX_PAGES).toLocaleString("en-US")}. A narrower time_min and time_max lists the latest events of a smaller window.`
  );
}

async function respondToEvent(client: GwsClient, calendarId: string, args: Record<string, unknown>) {
  const response = args.response as string;
  if (!["accepted", "declined", "tentative"].includes(response)) {
    throw new Error("calendar_respond_to_event: response must be accepted, declined or tentative.");
  }
  const eventId = requireNonBlank("calendar_respond_to_event", "event_id", args.event_id as string);
  const current = await client.api("calendar", "events", "get", {
    params: { calendarId, eventId, fields: "id,summary,attendees" },
  });
  const event = (current.data ?? {}) as {
    id?: string;
    summary?: string;
    attendees?: { email?: string; self?: boolean; responseStatus?: string; comment?: string }[];
  };
  const attendees = Array.isArray(event.attendees) ? event.attendees : [];
  const mine = attendees.findIndex((a) => a.self === true);
  if (mine === -1) {
    throw new Error(
      "calendar_respond_to_event: the connected account is not on this event's guest list, so there is no invitation to answer."
    );
  }
  // events.patch replaces the attendees list whole, so the list goes back
  // as it was read, with only this account's entry changed.
  const comment = typeof args.comment === "string" ? args.comment : undefined;
  const updated = attendees.map((a, i) =>
    i === mine ? { ...a, responseStatus: response, ...(comment !== undefined ? { comment } : {}) } : a
  );
  const result = await client.api("calendar", "events", "patch", {
    params: { calendarId, eventId, sendUpdates: (args.send_updates as string) || "all", fields: "id,summary,attendees" },
    jsonBody: { attendees: updated },
  });
  const after = (result.data ?? {}) as typeof event;
  const me = (Array.isArray(after.attendees) ? after.attendees : []).find((a) => a.self === true);
  return jsonResponse({
    event_id: after.id ?? eventId,
    summary: after.summary ?? event.summary,
    response: me?.responseStatus ?? response,
    ...(me?.comment !== undefined ? { comment: me.comment } : {}),
  });
}

const MAX_RANGE_MS = 31 * 24 * 3600 * 1000;

function boundedInt(name: string, value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`calendar_suggest_time: ${name} must be a whole number from ${min} to ${max}.`);
  }
  return n;
}

const HH_MM = /^(\d{2}):(\d{2})$/;

/**
 * A working-day bound: a whole hour as a number, exactly as before, or
 * "HH:mm" (SCRUM-531). The end may be "24:00", the end of the day. The label
 * keeps the old "9:00" form for whole hours and shows the minutes otherwise.
 */
function workingTime(name: string, value: unknown, fallback: number, isEnd: boolean) {
  const [lo, hi] = isEnd ? [1, 24] : [0, 23];
  let hour: number;
  let minute = 0;
  if (typeof value === "string" && value !== "") {
    const match = value.match(HH_MM);
    hour = match ? Number(match[1]) : NaN;
    minute = match ? Number(match[2]) : NaN;
    const total = hour * 60 + minute;
    const ok = match !== null && minute < 60 && (isEnd ? total >= 1 && total <= 24 * 60 : total <= 23 * 60 + 59);
    if (!ok) {
      throw new Error(
        isEnd
          ? `calendar_suggest_time: ${name} must be a whole hour from ${lo} to ${hi} or a time written HH:mm up to "24:00", such as "17:30".`
          : `calendar_suggest_time: ${name} must be a whole hour from ${lo} to ${hi} or a time written HH:mm, such as "09:30".`
      );
    }
  } else {
    hour = boundedInt(name, value, fallback, lo, hi);
  }
  return { hour, minute, minutes: hour * 60 + minute, label: `${hour}:${String(minute).padStart(2, "0")}` };
}

async function suggestTime(client: GwsClient, args: Record<string, unknown>) {
  const attendees = String(args.attendees ?? "")
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
  if (attendees.length === 0) throw new Error("calendar_suggest_time: name at least one attendee.");
  const duration = boundedInt("duration_minutes", args.duration_minutes, NaN, 5, 480);
  const start = Date.parse(String(args.time_min ?? ""));
  const end = Date.parse(String(args.time_max ?? ""));
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) {
    throw new Error("calendar_suggest_time: time_min and time_max must be ISO 8601 times, with time_max after time_min.");
  }
  if (end - start > MAX_RANGE_MS) throw new Error("calendar_suggest_time: the range can span at most 31 days.");
  const dayStart = workingTime("working_hours_start", args.working_hours_start, 9, false);
  const dayEnd = workingTime("working_hours_end", args.working_hours_end, 17, true);
  if (dayEnd.minutes <= dayStart.minutes) throw new Error("calendar_suggest_time: working_hours_end must be after working_hours_start.");
  const max = boundedInt("max_suggestions", args.max_suggestions, 5, 1, 20);

  let timeZone = typeof args.time_zone === "string" && args.time_zone.trim() !== "" ? args.time_zone.trim() : "";
  if (timeZone === "") {
    const primary = await client.api("calendar", "calendars", "get", { params: { calendarId: "primary", fields: "timeZone" } });
    timeZone = ((primary.data ?? {}) as { timeZone?: string }).timeZone ?? "UTC";
  }
  if (!isTimeZone(timeZone)) throw new Error(`calendar_suggest_time: "${timeZone}" is not an IANA time zone.`);

  const includeSelf = args.include_self !== false;
  const ids = [...(includeSelf ? ["primary"] : []), ...attendees];
  const result = await client.api("calendar", "freebusy", "query", {
    jsonBody: {
      timeMin: new Date(start).toISOString(),
      timeMax: new Date(end).toISOString(),
      items: ids.map((id) => ({ id })),
    },
  });
  const calendars = ((result.data ?? {}) as {
    calendars?: Record<string, { busy?: { start: string; end: string }[]; errors?: { reason?: string }[] }>;
  }).calendars ?? {};
  const busy: [number, number][] = [];
  const checked: string[] = [];
  const couldNotCheck: { id: string; reason: string }[] = [];
  for (const id of ids) {
    const entry = calendars[id];
    if (!entry || (Array.isArray(entry.errors) && entry.errors.length > 0)) {
      couldNotCheck.push({ id, reason: entry?.errors?.[0]?.reason ?? "notFound" });
      continue;
    }
    checked.push(id);
    for (const b of entry.busy ?? []) busy.push([Date.parse(b.start), Date.parse(b.end)]);
  }

  const slots = freeSlots(busy, {
    windowStart: start,
    windowEnd: end,
    durationMinutes: duration,
    dayStartHour: dayStart.hour,
    dayStartMinute: dayStart.minute,
    dayEndHour: dayEnd.hour,
    dayEndMinute: dayEnd.minute,
    includeWeekends: args.include_weekends === true,
    timeZone,
    max,
  });
  return jsonResponse({
    time_zone: timeZone,
    duration_minutes: duration,
    working_hours: `${dayStart.label}-${dayEnd.label}`,
    include_weekends: args.include_weekends === true,
    checked,
    could_not_check: couldNotCheck,
    suggestions: slots.map(([s, e]) => ({
      start: new Date(s).toISOString(),
      end: new Date(e).toISOString(),
      local: `${localLabel(s, timeZone)} to ${localLabel(e, timeZone).slice(11)}`,
    })),
  });
}
