import { randomUUID } from "node:crypto";
import type { GwsClient } from "../gws-client.js";
import { GwsApiError } from "../google-api/errors.js";
import { getDriveFileMeta } from "./drive-ops.js";
import { notFoundAnswer } from "./not-found.js";
import { isTimeZone } from "./calendar-slots.js";

/**
 * The request behind calendar_create_event and calendar_update_event
 * (SCRUM-531): the event fields an agent can set, checked before anything is
 * sent wherever Google would accept a value wrongly or refuse it vaguely.
 *
 * What Google does with each field, measured live before this was written:
 * a made-up Drive attachment, a made-up Meet code and reminder minutes over
 * four weeks are ACCEPTED (the last clamped); attachments without
 * supportsAttachments and Meet on a patch without conferenceDataVersion are
 * DROPPED; a recurrence on one occurrence's id is IGNORED; a repeating timed
 * event with no time zone and a bad zone name get a 400 that names neither
 * of our parameters. So each of those is checked here, in words that name
 * the field, and a check that refuses says "Nothing was sent."
 *
 * Compatibility (Manuel's rule): a call made with the parameters the tools
 * had before builds the request it built before. Two ruled exceptions on
 * update, both pinned in calendar-compat.test.ts: a timed start or end also
 * clears the stored date ("date": null), and a replaced guest list carries
 * the recorded response and optional flag of a guest who stays.
 */

type Args = Record<string, unknown>;
type Attendee = Record<string, unknown> & { email?: string; optional?: boolean; resource?: boolean; responseStatus?: string };
type Attachment = { fileId?: string; fileUrl?: string; title?: string; mimeType?: string };

const NOTHING_SENT = "Nothing was sent.";
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const RECURRENCE_LINE = /^(RRULE|EXRULE|RDATE|EXDATE)[:;]/;
const MEET_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;
const MAX_REMINDERS = 5;
const MAX_REMINDER_MINUTES = 40320;
const MAX_ATTACHMENTS = 25;

/** `replies_not_kept` in an update's answer: why a replaced guest list went
 * out without the replies and optional flags of guests who stayed. Absent
 * when they were carried, or when there was nothing to carry. */
const REPLIES_UNREAD = "the guest list could not be read first";
const REPLIES_REFUSED = "Google refused the replies; the list was sent without them";

/** The update arguments that edit the guest list without replacing it. */
export const GUEST_EDITS = ["add_attendees", "add_optional_attendees", "add_rooms", "remove_attendees"] as const;

function refuse(tool: string, words: string): never {
  throw new Error(`${tool}: ${words} ${NOTHING_SENT}`);
}

function given(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function notBoth(tool: string, args: Args, a: string, b: string, why = ""): void {
  if (given(args[a]) && given(args[b])) refuse(tool, `give ${a} or ${b}, not both${why}.`);
}

/** A comma-separated address list from one of the new attendee fields. The
 * same comma rule as `attendees`, but an empty entry or anything that is not
 * a bare address is refused: display names stay out (ruled). */
export function addressEntries(tool: string, field: string, value: unknown): string[] {
  if (!given(value) || value === "") return [];
  const entries = String(value).split(",").map((e) => e.trim());
  for (const entry of entries) {
    if (entry === "") refuse(tool, `${field} has an empty entry; it takes comma-separated email addresses.`);
    if (!/^[^\s<>"'(),@]+@[^\s<>"'(),@]+$/.test(entry)) {
      refuse(tool, `"${entry}" is not a plain email address; ${field} takes comma-separated email addresses.`);
    }
  }
  return entries;
}

/** The legacy `attendees` split, exactly as the tool has always done it. */
function legacyAttendees(value: unknown): string[] {
  return String(value)
    .split(",")
    .map((e) => e.trim());
}

const sameAddress = (a: string | undefined, b: string) => (a ?? "").toLowerCase() === b.toLowerCase();

/** One side of the event's time: a date for all-day, a time otherwise. On
 * update the other kind's stored fields are cleared, because patch merges
 * nested objects and Google refuses a start holding both. */
function eventTime(value: string, timeZone: string | undefined, onUpdate: boolean): Record<string, unknown> {
  if (DATE_ONLY.test(value)) {
    return onUpdate ? { date: value, dateTime: null, timeZone: null } : { date: value };
  }
  return { dateTime: value, ...(timeZone ? { timeZone } : {}), ...(onUpdate ? { date: null } : {}) };
}

function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function checkTimes(tool: string, args: Args): void {
  const start = typeof args.start === "string" ? args.start : undefined;
  const end = typeof args.end === "string" ? args.end : undefined;
  if (start !== undefined && end !== undefined) {
    if (DATE_ONLY.test(start) !== DATE_ONLY.test(end)) {
      throw new Error(`${tool}: start and end must both be dates (all-day) or both be times. ${NOTHING_SENT}`);
    }
    if (DATE_ONLY.test(start) && end <= start) {
      refuse(tool, `end is the day after the last day, so a one-day event on ${start} ends ${nextDay(start)}.`);
    }
  }
  if (given(args.time_zone)) {
    const zone = String(args.time_zone);
    if (!isTimeZone(zone) || zone.trim() === "") refuse(tool, `"${zone}" is not an IANA time zone, such as America/Los_Angeles.`);
  }
}

/** Throws unless `time_zone` is a real zone; for the list tool. */
export function checkTimeZoneArg(tool: string, value: unknown): string | undefined {
  if (!given(value)) return undefined;
  const zone = String(value);
  if (zone.trim() === "" || !isTimeZone(zone)) refuse(tool, `"${zone}" is not an IANA time zone, such as America/Los_Angeles.`);
  return zone;
}

const NEEDS_ZONE =
  "a repeating timed event needs time_zone, such as America/Los_Angeles, so its occurrences keep their local time across daylight saving changes.";

function recurrenceLines(tool: string, value: unknown): string[] {
  const lines = (value as unknown[]).map((l) => String(l));
  for (const line of lines) {
    if (!RECURRENCE_LINE.test(line)) {
      refuse(
        tool,
        `recurrence takes RFC 5545 lines that start RRULE:, EXRULE:, RDATE:, or EXDATE:, such as RRULE:FREQ=WEEKLY;BYDAY=MO; "${line}" is not one.`
      );
    }
  }
  return lines;
}

/** The meeting code in a Meet link or a bare code, or a refusal. */
function meetCode(tool: string, value: unknown): string {
  const raw = String(value).trim();
  let code = raw;
  if (/^https?:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      refuse(tool, "meet_url takes a Google Meet link or code such as abc-defg-hij.");
    }
    code = url.hostname === "meet.google.com" ? url.pathname.replace(/^\/+|\/+$/g, "") : "";
  }
  if (!MEET_CODE.test(code)) refuse(tool, "meet_url takes a Google Meet link or code such as abc-defg-hij.");
  return code;
}

function meetConference(code: string) {
  return {
    conferenceSolution: { key: { type: "hangoutsMeet" } },
    conferenceId: code,
    entryPoints: [{ entryPointType: "video", uri: `https://meet.google.com/${code}` }],
  };
}

function newMeet() {
  return {
    createRequest: {
      requestId: `meet-${randomUUID()}`,
      conferenceSolutionKey: { type: "hangoutsMeet" },
    },
  };
}

function reminderOverrides(tool: string, value: unknown): { method: string; minutes: number }[] {
  const list = value as unknown[];
  if (list.length > MAX_REMINDERS) refuse(tool, `reminders takes at most ${MAX_REMINDERS} entries.`);
  return list.map((entry, i) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      refuse(tool, `reminders[${i}] must be an object such as {"method": "popup", "minutes": 10}.`);
    }
    const { method, minutes } = entry as { method?: unknown; minutes?: unknown };
    if (method !== "popup" && method !== "email") refuse(tool, `reminders[${i}].method must be "popup" or "email".`);
    if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 0 || minutes > MAX_REMINDER_MINUTES) {
      refuse(tool, `reminders[${i}].minutes must be a whole number from 0 to ${MAX_REMINDER_MINUTES} (four weeks).`);
    }
    return { method, minutes };
  });
}

/** A Drive file id from a bare id or a Drive or Docs link, or a refusal. */
export function driveFileId(tool: string, field: string, value: unknown): string {
  const raw = String(value).trim();
  if (/^[A-Za-z0-9_-]{10,}$/.test(raw)) return raw;
  try {
    const url = new URL(raw);
    if (url.hostname === "drive.google.com" || url.hostname === "docs.google.com") {
      const byPath = url.pathname.match(/\/d\/([A-Za-z0-9_-]{10,})/)?.[1];
      const byQuery = url.searchParams.get("id");
      const id = byPath ?? (byQuery && /^[A-Za-z0-9_-]{10,}$/.test(byQuery) ? byQuery : undefined);
      if (id) return id;
    }
  } catch {
    // Not a URL; refused below.
  }
  refuse(tool, `${field} takes Drive file IDs or Drive links; "${raw}" is neither.`);
}

function attachmentIds(tool: string, field: string, value: unknown): string[] {
  const list = value as unknown[];
  if (list.length > MAX_ATTACHMENTS) refuse(tool, `${field} takes at most ${MAX_ATTACHMENTS} files.`);
  return list.map((v) => driveFileId(tool, field, v));
}

/** Each file read from Drive before it is attached: Google stores a made-up
 * id or a non-Drive link without a word, so this is the only check there is.
 * A miss is Drive's own not-found answer, led by what it stopped. */
async function readAttachments(client: GwsClient, tool: string, ids: string[], stopped: string): Promise<Attachment[]> {
  const out: Attachment[] = [];
  for (const id of ids) {
    try {
      const meta = await getDriveFileMeta<{ id?: string; name?: string; mimeType?: string; webViewLink?: string }>(
        client,
        id,
        "id,name,mimeType,webViewLink"
      );
      out.push({
        fileId: meta.id ?? id,
        fileUrl: meta.webViewLink ?? `https://drive.google.com/open?id=${id}`,
        title: meta.name,
        mimeType: meta.mimeType,
      });
    } catch (err) {
      if (!(err instanceof GwsApiError)) throw err;
      const words = (await notFoundAnswer(client, err)) ?? err.message;
      // Typed, with Google's status and reason, so metering reads it as
      // Google's refusal; no request on it, so the words are not replaced.
      throw new GwsApiError(`${tool}: the attachment ${id} could not be read, so the event was not ${stopped}. ${words}`, err.status, err.reason);
    }
  }
  return out;
}

/** The fields both tools set the same way. */
function plainFields(tool: string, args: Args, body: Record<string, unknown>): void {
  if (given(args.reminders)) {
    body.reminders = { useDefault: false, overrides: reminderOverrides(tool, args.reminders) };
  } else if (typeof args.use_default_reminders === "boolean") {
    body.reminders = { useDefault: args.use_default_reminders };
  }
  if (given(args.color_id)) body.colorId = args.color_id;
  if (given(args.visibility)) body.visibility = args.visibility;
  if (args.availability === "free") body.transparency = "transparent";
  else if (args.availability === "busy") body.transparency = "opaque";
  if (typeof args.guests_can_modify === "boolean") body.guestsCanModify = args.guests_can_modify;
  if (typeof args.guests_can_invite_others === "boolean") body.guestsCanInviteOthers = args.guests_can_invite_others;
  if (typeof args.guests_can_see_other_guests === "boolean") body.guestsCanSeeOtherGuests = args.guests_can_see_other_guests;
}

function sharedChecks(tool: string, args: Args): void {
  checkTimes(tool, args);
  // A false beside its partner asks for nothing contradictory.
  if (args.add_meet === true && given(args.meet_url)) refuse(tool, "give add_meet or meet_url, not both.");
  if (args.use_default_reminders === true && given(args.reminders)) refuse(tool, "give reminders or use_default_reminders, not both.");
}

/** When Google refuses a request that carried a repeat rule as invalid, the
 * rule is named. Keyed on the request and Google's reason, never its words. */
function withRecurrenceWords(tool: string, lines: string[] | undefined, err: unknown): unknown {
  if (!lines || lines.length === 0 || !(err instanceof GwsApiError) || err.status !== 400 || err.reason !== "invalid") return err;
  return new GwsApiError(
    `${tool}: Google refused the repeat rule "${lines.join("\n")}" as invalid; it takes RFC 5545 lines such as RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO. (Google: 400 invalid)`,
    err.status,
    err.reason,
    err.request
  );
}

export async function createEvent(client: GwsClient, calendarId: string, args: Args) {
  const tool = "calendar_create_event";
  sharedChecks(tool, args);
  const timeZone = given(args.time_zone) ? String(args.time_zone) : undefined;
  const allDay = typeof args.start === "string" && DATE_ONLY.test(args.start);
  const lines = given(args.recurrence) ? recurrenceLines(tool, args.recurrence) : undefined;
  if (lines && lines.length > 0 && !allDay && !timeZone) refuse(tool, NEEDS_ZONE);
  const optional = addressEntries(tool, "optional_attendees", args.optional_attendees);
  const rooms = addressEntries(tool, "rooms", args.rooms);
  const meet = given(args.meet_url) ? meetCode(tool, args.meet_url) : undefined;
  const attachIds = given(args.attachments) ? attachmentIds(tool, "attachments", args.attachments) : undefined;

  const body: Record<string, unknown> = {};
  if (args.summary) body.summary = args.summary;
  if (args.description) body.description = args.description;
  if (args.location) body.location = args.location;
  if (args.start) body.start = eventTime(String(args.start), timeZone, false);
  if (args.end) body.end = eventTime(String(args.end), timeZone, false);
  if (lines && lines.length > 0) body.recurrence = lines;

  const attendees: Attendee[] = [];
  if (args.attendees) attendees.push(...legacyAttendees(args.attendees).map((email) => ({ email })));
  attendees.push(...optional.map((email) => ({ email, optional: true })));
  attendees.push(...rooms.map((email) => ({ email, resource: true })));
  if (attendees.length > 0) body.attendees = attendees;

  if (args.add_meet) body.conferenceData = newMeet();
  if (meet) body.conferenceData = meetConference(meet);
  plainFields(tool, args, body);

  const params: Record<string, unknown> = {
    calendarId,
    sendUpdates: (args.send_updates as string) || "all",
  };
  if (args.add_meet || meet) params.conferenceDataVersion = 1;
  if (attachIds) {
    body.attachments = await readAttachments(client, tool, attachIds, "created");
    params.supportsAttachments = true;
  }

  try {
    return (await client.api("calendar", "events", "insert", { params, jsonBody: body })).data;
  } catch (err) {
    throw withRecurrenceWords(tool, lines, err);
  }
}

export async function updateEvent(client: GwsClient, calendarId: string, args: Args) {
  const tool = "calendar_update_event";
  sharedChecks(tool, args);
  for (const edit of GUEST_EDITS) notBoth(tool, args, "attendees", edit, "; attendees replaces the whole guest list");
  const timeZone = given(args.time_zone) ? String(args.time_zone) : undefined;
  if (timeZone && !args.start && !args.end) {
    refuse(tool, "time_zone is the zone start and end are read in, so it goes with start or end.");
  }
  const lines = given(args.recurrence) ? recurrenceLines(tool, args.recurrence) : undefined;
  const adds = addressEntries(tool, "add_attendees", args.add_attendees);
  const addOptional = addressEntries(tool, "add_optional_attendees", args.add_optional_attendees);
  const addRooms = addressEntries(tool, "add_rooms", args.add_rooms);
  const removes = addressEntries(tool, "remove_attendees", args.remove_attendees);
  for (const address of [...adds, ...addOptional, ...addRooms]) {
    if (removes.some((r) => sameAddress(r, address))) refuse(tool, `${address.toLowerCase()} is both added and removed.`);
  }
  const meet = given(args.meet_url) ? meetCode(tool, args.meet_url) : undefined;
  const addAttachIds = given(args.add_attachments) ? attachmentIds(tool, "add_attachments", args.add_attachments) : undefined;
  const removeAttachIds = given(args.remove_attachments) ? attachmentIds(tool, "remove_attachments", args.remove_attachments) : undefined;

  const editsGuests = adds.length + addOptional.length + addRooms.length + removes.length > 0;
  const replacesGuests = Boolean(args.attendees);
  const editsAttachments = Boolean(addAttachIds || removeAttachIds);
  const newAttachments = addAttachIds ? await readAttachments(client, tool, addAttachIds, "changed") : [];

  // One read for everything a change has to know about the stored event.
  const fields = [
    ...(editsGuests || replacesGuests ? ["attendees"] : []),
    // A guest-list edit patches the list back, so it has to know the list
    // it read is whole: Google omits guests a non-organizer may not see.
    ...(editsGuests ? ["attendeesOmitted", "organizer"] : []),
    ...(editsAttachments ? ["attachments"] : []),
    ...(lines ? ["recurringEventId", "start"] : []),
    ...(args.add_meet ? ["hangoutLink", "conferenceData"] : []),
  ];
  const eventId = args.event_id;
  // An attendees replace made the old way reads the list only to carry
  // replies, so that read is best effort: if it fails, the old request goes
  // out unchanged. A read any new parameter needs still fails loudly.
  const carryOnlyRead = replacesGuests && fields.length === 1;
  let repliesNotKept: string | undefined;
  const readStored = async () =>
    fields.length > 0 ? ((await client.api("calendar", "events", "get", { params: { calendarId, eventId, fields: fields.join(",") } })).data ?? {}) : {};
  let storedData: unknown;
  try {
    storedData = await readStored();
  } catch (err) {
    if (!carryOnlyRead) throw err;
    storedData = {};
    repliesNotKept = REPLIES_UNREAD;
  }
  const stored = storedData as {
    attendees?: Attendee[];
    attendeesOmitted?: boolean;
    organizer?: { email?: string };
    attachments?: Attachment[];
    recurringEventId?: string;
    start?: { date?: string; dateTime?: string; timeZone?: string };
    hangoutLink?: string;
    conferenceData?: unknown;
  };

  if (editsGuests && stored.attendeesOmitted === true) {
    const owner = stored.organizer?.email ? ` (${stored.organizer.email})` : "";
    refuse(
      tool,
      `this event's guest list is not fully visible to this account, so guests cannot be added or removed without risking the others; the organizer's account${owner} can do it.`
    );
  }

  if (lines) {
    if (stored.recurringEventId) {
      refuse(tool, `recurrence can be changed on the series ID, ${stored.recurringEventId}, not on one occurrence.`);
    }
    const startIsDate = typeof args.start === "string" ? DATE_ONLY.test(args.start) : Boolean(stored.start?.date);
    if (lines.length > 0 && !startIsDate && !timeZone && !stored.start?.timeZone) refuse(tool, NEEDS_ZONE);
  }

  const body: Record<string, unknown> = {};
  if (args.summary) body.summary = args.summary;
  if (args.description) body.description = args.description;
  if (args.location) body.location = args.location;
  if (args.start) body.start = eventTime(String(args.start), timeZone, true);
  if (args.end) body.end = eventTime(String(args.end), timeZone, true);
  if (lines) body.recurrence = lines;

  const current = Array.isArray(stored.attendees) ? stored.attendees : [];
  // Exactly what the tool sent for attendees before the carry existed.
  const bareAttendees = replacesGuests ? legacyAttendees(args.attendees).map((email) => ({ email })) : undefined;
  let carried = false;
  if (replacesGuests) {
    // Still a replace, in the caller's order. A guest who stays keeps the
    // response and optional flag Google recorded (ruled, SCRUM-531).
    body.attendees = legacyAttendees(args.attendees).map((email) => {
      const kept = current.find((a) => sameAddress(a.email, email));
      if (kept?.optional || kept?.responseStatus) carried = true;
      return {
        email,
        ...(kept?.optional ? { optional: true } : {}),
        ...(kept?.responseStatus ? { responseStatus: kept.responseStatus } : {}),
      };
    });
  }
  const notOnEvent: string[] = [];
  if (editsGuests) {
    // The list goes back as it was read, changed only where asked, the way
    // calendar_respond_to_event already does it.
    let list: Attendee[] = current.map((a) => ({ ...a }));
    const upsert = (email: string, make: Attendee, change: (a: Attendee) => Attendee) => {
      const i = list.findIndex((a) => sameAddress(a.email, email));
      if (i === -1) list.push(make);
      else list[i] = change(list[i]);
    };
    for (const email of adds) {
      upsert(email, { email }, ({ optional: _optional, ...rest }) => rest);
    }
    for (const email of addOptional) upsert(email, { email, optional: true }, (a) => ({ ...a, optional: true }));
    for (const email of addRooms) upsert(email, { email, resource: true }, (a) => a);
    for (const email of removes) {
      const before = list.length;
      list = list.filter((a) => !sameAddress(a.email, email));
      if (list.length === before) notOnEvent.push(email);
    }
    body.attendees = list;
  }

  const notAttached: string[] = [];
  if (editsAttachments) {
    let list: Attachment[] = Array.isArray(stored.attachments) ? stored.attachments.map((a) => ({ ...a })) : [];
    const has = (a: Attachment, id: string) => a.fileId === id || (a.fileUrl ?? "").includes(id);
    for (const added of newAttachments) if (!list.some((a) => has(a, added.fileId!))) list.push(added);
    for (const id of removeAttachIds ?? []) {
      const before = list.length;
      list = list.filter((a) => !has(a, id));
      if (list.length === before) notAttached.push(id);
    }
    body.attachments = list;
  }

  const params: Record<string, unknown> = {
    calendarId,
    eventId,
    sendUpdates: (args.send_updates as string) || "all",
  };
  const hasMeet = Boolean(stored.hangoutLink || stored.conferenceData);
  if (args.add_meet && !hasMeet) {
    body.conferenceData = newMeet();
    params.conferenceDataVersion = 1;
  }
  if (meet) {
    body.conferenceData = meetConference(meet);
    params.conferenceDataVersion = 1;
  }
  if (editsAttachments) params.supportsAttachments = true;
  plainFields(tool, args, body);

  let data: unknown;
  try {
    data = (await client.api("calendar", "events", "patch", { params, jsonBody: body })).data;
  } catch (err) {
    // A patch that carried replies and was refused for its content is sent
    // once more exactly as the tool sent it before the carry: never on 401
    // or 404, and never for a body that carried nothing.
    if (!(carried && err instanceof GwsApiError && (err.status === 400 || err.status === 403))) {
      throw withRecurrenceWords(tool, lines, err);
    }
    try {
      data = (await client.api("calendar", "events", "patch", { params, jsonBody: { ...body, attendees: bareAttendees } })).data;
    } catch (retryErr) {
      throw withRecurrenceWords(tool, lines, retryErr);
    }
    repliesNotKept = REPLIES_REFUSED;
  }
  if (notOnEvent.length === 0 && notAttached.length === 0 && repliesNotKept === undefined) return data;
  return {
    ...((data ?? {}) as Record<string, unknown>),
    ...(repliesNotKept !== undefined ? { replies_not_kept: repliesNotKept } : {}),
    ...(notOnEvent.length > 0 ? { not_on_event: notOnEvent } : {}),
    ...(notAttached.length > 0 ? { not_attached: notAttached } : {}),
  };
}
