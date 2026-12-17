import type { GwsClient } from "../gws-client.js";
import { GwsApiError } from "../google-api/errors.js";
import { isTimeZone, zonedToUtc } from "./calendar-slots.js";

/**
 * calendar_delete_event with this_and_following (SCRUM-531, PR 2).
 *
 * The Calendar API has no flag for "this and following". Measured live: the
 * series' RRULE is patched to end before the chosen occurrence (COUNT
 * replaced by an UNTIL) and the occurrences from it on are gone, while every
 * exception before the cut is kept as it was. So, given one occurrence's id,
 * this reads the occurrence, reads its series, rewrites the one RRULE to an
 * UNTIL one second before the occurrence's original start (a date, the day
 * before, for an all-day series), keeps every other rule part and line, and
 * patches the series with the tool's send_updates.
 *
 * The rewrite may only ever SHORTEN the series: an UNTIL later than where the
 * rule ends now would bring back occurrences for every guest, with mail. So
 * before the patch it refuses:
 *  - anything but a confirmed occurrence (Google answers a cancelled
 *    occurrence's id with 200 and status "cancelled", measured live; an id
 *    past the end, or on a day the rule does not hit, is a 404);
 *  - a series id, and an event that does not repeat;
 *  - a series that already ends before the cut: an UNTIL at or before the new
 *    one, or a COUNT already used up before the cut, counted by one bounded
 *    events.instances read (showDeleted, so a deleted occurrence still
 *    counts, as it does toward COUNT) plus the EXDATEs before the cut;
 *  - a cut that would leave no occurrence before it, asked of Google with one
 *    events.instances read (timeMax the cut, one result; showDeleted false
 *    leaves cancelled occurrences out, measured live);
 *  - a series start, UNTIL, RDATE or EXDATE it cannot read, several RRULEs or
 *    none, and an RDATE on or after the cut, which the UNTIL does not end.
 *
 * The patch carries If-Match with the etag the series was read with, so a
 * change made meanwhile is a 412, answered in words, and the series stays as
 * it was. Each refusal before the patch sends nothing.
 */

type Args = Record<string, unknown>;
type When = { date?: string; dateTime?: string; timeZone?: string };
type Cut = { ms: number; date: string; allDay: boolean };

const TOOL = "calendar_delete_event";
const NOTHING_SENT = "Nothing was sent.";
/** The most occurrences before the cut one instances read counts for a COUNT rule. */
const MAX_COUNTED = 2500;

function refuse(words: string): never {
  throw new Error(`${TOOL}: ${words} ${NOTHING_SENT}`);
}

const compact = (iso: string) => iso.replace(/[-:]/g, "");

/** The instant an occurrence starts, and its date as written, or null. */
function cutOf(when: When | undefined): Cut | null {
  if (when?.date && /^\d{4}-\d{2}-\d{2}$/.test(when.date)) {
    return { ms: Date.parse(`${when.date}T00:00:00Z`), date: compact(when.date), allDay: true };
  }
  if (when?.dateTime) {
    const ms = Date.parse(when.dateTime);
    if (!Number.isNaN(ms)) return { ms, date: compact(when.dateTime.slice(0, 10)), allDay: false };
  }
  return null;
}

/** The UNTIL value one second before the cut: a UTC time, or for an all-day
 * series the day before as a date (RFC 5545 keeps UNTIL the type of DTSTART). */
function untilBefore(cut: Cut): string {
  if (cut.allDay) return compact(new Date(cut.ms - 86_400_000).toISOString().slice(0, 10));
  return `${compact(new Date(cut.ms - 1000).toISOString().slice(0, 19))}Z`;
}

/** The instants an RDATE or EXDATE line names, judged against the cut: a
 * date by the cut's date, a UTC time exactly, a local time in its TZID or the
 * series' zone. Null when a value cannot be read, which refuses. A date value
 * is returned as the cut's own instant when it is the cut's date or later, so
 * "on or after" reads the same either way. */
function lineInstants(line: string, cut: Cut, seriesZone: string | undefined): number[] | null {
  const colon = line.indexOf(":");
  if (colon === -1) return null;
  const params = line.slice(0, colon).split(";").slice(1);
  const param = (name: string) => params.find((p) => p.toUpperCase().startsWith(`${name}=`))?.slice(name.length + 1);
  const valueType = param("VALUE")?.toUpperCase();
  if (valueType !== undefined && valueType !== "DATE" && valueType !== "DATE-TIME") return null;
  const zone = param("TZID") ?? seriesZone;
  const out: number[] = [];
  for (const value of line.slice(colon + 1).split(",")) {
    if (/^\d{8}$/.test(value)) {
      out.push(value >= cut.date ? cut.ms : Date.UTC(Number(value.slice(0, 4)), Number(value.slice(4, 6)) - 1, Number(value.slice(6, 8))));
      continue;
    }
    const m = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
    if (!m) return null;
    const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
    if (m[7] === "Z") out.push(Date.UTC(y, mo - 1, d, h, mi, s));
    else if (zone && isTimeZone(zone)) out.push(zonedToUtc(y, mo, d, h, mi, zone) + s * 1000);
    else return null;
  }
  return out;
}

type Trim =
  | { lines: string[]; count?: number; exdatesBefore: number[] }
  | { why: string }
  | { endsBefore: true };

/** The series' lines with its one RRULE ended before the cut, or why not. It
 * only ever shortens: an UNTIL at or before the new one ends the series
 * before the cut already. A COUNT is returned for the caller to count. */
export function trimmedRecurrence(lines: string[], cut: Cut, seriesZone: string | undefined): Trim {
  const rules = lines.filter((l) => /^RRULE[:;]/i.test(l));
  if (rules.length === 0) return { why: "it has no RRULE line" };
  if (rules.length > 1) return { why: `it has ${rules.length} RRULE lines` };
  if (!/^RRULE:/i.test(rules[0])) return { why: "its RRULE line is not in the form RRULE:<parts>" };
  for (const line of lines.filter((l) => /^RDATE[:;]/i.test(l))) {
    const instants = lineInstants(line, cut, seriesZone);
    if (instants === null) return { why: "an RDATE cannot be read" };
    if (instants.some((ms) => ms >= cut.ms)) return { why: "an RDATE falls on or after this occurrence" };
  }

  const parts = rules[0].slice("RRULE:".length).split(";");
  const newUntil = untilBefore(cut);
  const oldUntil = parts.find((p) => /^UNTIL=/i.test(p))?.slice("UNTIL=".length);
  if (oldUntil !== undefined) {
    const comparable = cut.allDay ? /^\d{8}$/.test(oldUntil) : /^\d{8}T\d{6}Z$/.test(oldUntil);
    if (!comparable) return { why: "its UNTIL cannot be compared with this occurrence" };
    // Both are the same fixed-width form, so the strings order as the times.
    if (oldUntil <= newUntil) return { endsBefore: true };
  }
  const countPart = parts.find((p) => /^COUNT=/i.test(p));
  const count = countPart ? Number(countPart.slice("COUNT=".length)) : undefined;
  if (count !== undefined && !(Number.isInteger(count) && count > 0)) return { why: "its COUNT cannot be read" };
  const exdatesBefore: number[] = [];
  if (count !== undefined) {
    for (const line of lines.filter((l) => /^EXDATE[:;]/i.test(l))) {
      const instants = lineInstants(line, cut, seriesZone);
      if (instants === null) return { why: "an EXDATE cannot be read" };
      exdatesBefore.push(...instants.filter((ms) => ms < cut.ms));
    }
  }

  const until = `UNTIL=${newUntil}`;
  const kept = parts.filter((p, i) => !/^(COUNT|UNTIL)=/i.test(p) || i === parts.findIndex((q) => /^(COUNT|UNTIL)=/i.test(q)));
  const at = kept.findIndex((p) => /^(COUNT|UNTIL)=/i.test(p));
  if (at === -1) kept.push(until);
  else kept[at] = until;
  return {
    lines: lines.map((line) => (line === rules[0] ? `RRULE:${kept.join(";")}` : line)),
    count,
    exdatesBefore,
  };
}

type Instance = { id?: string; status?: string; originalStartTime?: When };

export async function deleteThisAndFollowing(client: GwsClient, calendarId: string, args: Args) {
  const eventId = String(args.event_id ?? "");
  let read: unknown;
  try {
    read = (
      await client.api("calendar", "events", "get", {
        params: { calendarId, eventId, fields: "id,status,recurringEventId,originalStartTime,recurrence" },
      })
    ).data;
  } catch (err) {
    if (!(err instanceof GwsApiError) || err.status !== 404) throw err;
    // Typed, with Google's status and reason, and no request on it, so the
    // CallTool catch keeps these words.
    throw new GwsApiError(
      `${TOOL}: Google Calendar has no occurrence ${eventId}; an ID past the series' end, or on a day its rule does not hit, reads this way, so there is nothing to end the series before. ${NOTHING_SENT} (Google: 404 ${err.reason ?? "notFound"})`,
      err.status,
      err.reason
    );
  }
  const occurrence = (read ?? {}) as { status?: string; recurringEventId?: string; originalStartTime?: When; recurrence?: string[] };

  const seriesId = occurrence.recurringEventId;
  if (!seriesId) {
    if (Array.isArray(occurrence.recurrence) && occurrence.recurrence.length > 0) {
      refuse(
        `this_and_following takes one occurrence's ID, and ${eventId} is the series ID; the series ID without this_and_following deletes every occurrence.`
      );
    }
    refuse(`this_and_following takes one occurrence of a repeating event, and ${eventId} does not repeat.`);
  }
  if (occurrence.status !== "confirmed") {
    refuse(
      `${eventId} is not a confirmed occurrence (Google reports its status as ${occurrence.status ?? "absent"}), so the series is not ended before it.`
    );
  }
  const cut = cutOf(occurrence.originalStartTime);
  if (!cut) refuse(`Google gave no original start for ${eventId}, so the series cannot be ended before it.`);

  const series = ((
    await client.api("calendar", "events", "get", { params: { calendarId, eventId: seriesId, fields: "id,etag,recurrence,start" } })
  ).data ?? {}) as { etag?: string; recurrence?: string[]; start?: When };
  if (!cutOf(series.start)) refuse(`Google gave no start for the series ${seriesId} that can be read, so it is not changed.`);
  if (typeof series.etag !== "string" || series.etag === "") {
    refuse(
      `Google gave no version (etag) for the series ${seriesId}, so a change made to it meanwhile could not be detected; it is not changed.`
    );
  }
  const trimmed = trimmedRecurrence(Array.isArray(series.recurrence) ? series.recurrence : [], cut, series.start?.timeZone);
  const cannot: (why: string) => never = (why) =>
    refuse(
      `the series' repeat rule cannot be ended before this occurrence safely, because ${why}. The series is unchanged; calendar_update_event's recurrence on the series ID, ${seriesId}, sets the rule whole.`
    );
  const endsBefore: () => never = () =>
    refuse(`the series already ends before ${eventId}, so ending it there would add occurrences, not remove them.`);
  if ("why" in trimmed) cannot(trimmed.why);
  if ("endsBefore" in trimmed) endsBefore();

  const timeMax = new Date(cut.ms).toISOString();
  const before = (i: Instance) => {
    const at = cutOf(i.originalStartTime);
    return at !== null && at.ms < cut.ms;
  };

  // An occurrence has to remain before the cut, or the trim would leave a
  // series with none. Asked of Google, not judged from DTSTART: a DTSTART the
  // rule does not hit, and earlier occurrences deleted, both read right here.
  const remain = ((
    await client.api("calendar", "events", "instances", {
      params: { calendarId, eventId: seriesId, timeMax, maxResults: 1, fields: "items(id,originalStartTime)" },
    })
  ).data ?? {}) as { items?: Instance[] };
  if (!(Array.isArray(remain.items) && remain.items.some(before))) {
    refuse(
      `no occurrence of the series would remain before ${eventId}, so this and following is the whole series; the series ID, ${seriesId}, without this_and_following deletes it.`
    );
  }

  if (trimmed.count !== undefined) {
    // COUNT counts every occurrence the rule makes, deleted ones too: the
    // ones Google lists as cancelled and the EXDATEs. If that many fall
    // before the cut, the series ends before it already.
    const counted = ((
      await client.api("calendar", "events", "instances", {
        params: {
          calendarId,
          eventId: seriesId,
          timeMax,
          maxResults: Math.min(trimmed.count, MAX_COUNTED),
          showDeleted: true,
          fields: "items(id,status,originalStartTime),nextPageToken",
        },
      })
    ).data ?? {}) as { items?: Instance[]; nextPageToken?: string };
    const starts = new Set<number>(trimmed.exdatesBefore);
    for (const item of Array.isArray(counted.items) ? counted.items : []) {
      if (before(item)) starts.add(cutOf(item.originalStartTime)!.ms);
    }
    if (starts.size >= trimmed.count) endsBefore();
    if (counted.nextPageToken) cannot(`more than ${MAX_COUNTED.toLocaleString("en-US")} of its occurrences fall before it`);
  }

  let result;
  try {
    result = await client.api("calendar", "events", "patch", {
      params: { calendarId, eventId: seriesId, sendUpdates: (args.send_updates as string) || "all", fields: "id,recurrence" },
      jsonBody: { recurrence: trimmed.lines },
      ifMatch: series.etag,
    });
  } catch (err) {
    if (!(err instanceof GwsApiError) || err.status !== 412) throw err;
    throw new GwsApiError(
      `${TOOL}: the series ${seriesId} changed after it was read, so Google refused the change and the series is as it was; no one was emailed. Reading the series again shows its new state. (Google: 412 ${err.reason ?? "conditionNotMet"})`,
      err.status,
      err.reason
    );
  }
  const after = (result.data ?? {}) as { recurrence?: string[] };
  return {
    message: "This and following occurrences deleted.",
    series_id: seriesId,
    deleted_from: occurrence.originalStartTime?.date ?? occurrence.originalStartTime?.dateTime,
    recurrence: Array.isArray(after.recurrence) ? after.recurrence : trimmed.lines,
  };
}
