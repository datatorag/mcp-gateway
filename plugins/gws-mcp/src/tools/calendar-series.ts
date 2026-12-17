import type { GwsClient } from "../gws-client.js";
import { isTimeZone, zonedToUtc } from "./calendar-slots.js";

/**
 * calendar_delete_event with this_and_following (SCRUM-531, PR 2).
 *
 * The Calendar API has no flag for "this and following". Measured live: the
 * series' RRULE is patched to end before the chosen occurrence (COUNT
 * replaced by an UNTIL) and the occurrences from it on are gone. So, given
 * one occurrence's id, this reads the occurrence, reads its series, rewrites
 * the one RRULE to an UNTIL one second before the occurrence's original
 * start (a date, the day before, for an all-day series), keeps every other
 * rule part and line, and patches the series with the tool's send_updates.
 *
 * What it cannot rewrite safely is refused before the patch: a series id, an
 * event that does not repeat, the first occurrence (which would leave a
 * series with none), several RRULEs or none, and an RDATE on or after the
 * occurrence or one it cannot read, because an RDATE adds an occurrence the
 * UNTIL does not end.
 */

type Args = Record<string, unknown>;
type When = { date?: string; dateTime?: string; timeZone?: string };

const TOOL = "calendar_delete_event";
const NOTHING_SENT = "Nothing was sent.";

function refuse(words: string): never {
  throw new Error(`${TOOL}: ${words} ${NOTHING_SENT}`);
}

const compact = (iso: string) => iso.replace(/[-:]/g, "");

/** The instant an occurrence starts, and its date as written, or null. */
function cutOf(when: When | undefined): { ms: number; date: string; allDay: boolean } | null {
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
function untilBefore(cut: { ms: number; allDay: boolean }): string {
  if (cut.allDay) return compact(new Date(cut.ms - 86_400_000).toISOString().slice(0, 10));
  return `${compact(new Date(cut.ms - 1000).toISOString().slice(0, 19))}Z`;
}

/** Whether every value of an RDATE line falls before the cut. Null when a
 * value cannot be read, which refuses. */
function rdateBefore(line: string, cut: { ms: number; date: string }, seriesZone: string | undefined): boolean | null {
  const colon = line.indexOf(":");
  if (colon === -1) return null;
  const params = line.slice(0, colon).split(";").slice(1);
  const values = line.slice(colon + 1).split(",");
  const param = (name: string) => params.find((p) => p.toUpperCase().startsWith(`${name}=`))?.slice(name.length + 1);
  const valueType = param("VALUE")?.toUpperCase();
  if (valueType !== undefined && valueType !== "DATE" && valueType !== "DATE-TIME") return null;
  const zone = param("TZID") ?? seriesZone;
  for (const value of values) {
    let ms: number;
    if (/^\d{8}$/.test(value)) {
      if (value >= cut.date) return false;
      continue;
    }
    const m = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
    if (!m) return null;
    const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
    if (m[7] === "Z") ms = Date.UTC(y, mo - 1, d, h, mi, s);
    else if (zone && isTimeZone(zone)) ms = zonedToUtc(y, mo, d, h, mi, zone) + s * 1000;
    else return null;
    if (ms >= cut.ms) return false;
  }
  return true;
}

/** The series' lines with its one RRULE ended before the cut, or why not. */
export function trimmedRecurrence(
  lines: string[],
  cut: { ms: number; date: string; allDay: boolean },
  seriesZone: string | undefined
): { lines: string[] } | { why: string } {
  const rules = lines.filter((l) => /^RRULE[:;]/i.test(l));
  if (rules.length === 0) return { why: "it has no RRULE line" };
  if (rules.length > 1) return { why: `it has ${rules.length} RRULE lines` };
  if (!/^RRULE:/i.test(rules[0])) return { why: "its RRULE line is not in the form RRULE:<parts>" };
  for (const line of lines.filter((l) => /^RDATE[:;]/i.test(l))) {
    const before = rdateBefore(line, cut, seriesZone);
    if (before === null) return { why: "an RDATE cannot be read" };
    if (!before) return { why: "an RDATE falls on or after this occurrence" };
  }
  const until = `UNTIL=${untilBefore(cut)}`;
  return {
    lines: lines.map((line) => {
      if (line !== rules[0]) return line;
      const parts = line.slice("RRULE:".length).split(";");
      const end = parts.findIndex((p) => /^(COUNT|UNTIL)=/i.test(p));
      const kept = parts.filter((p, i) => i === end || !/^(COUNT|UNTIL)=/i.test(p));
      const at = kept.findIndex((p) => /^(COUNT|UNTIL)=/i.test(p));
      if (at === -1) kept.push(until);
      else kept[at] = until;
      return `RRULE:${kept.join(";")}`;
    }),
  };
}

export async function deleteThisAndFollowing(client: GwsClient, calendarId: string, args: Args) {
  const eventId = String(args.event_id ?? "");
  const occurrence = ((
    await client.api("calendar", "events", "get", {
      params: { calendarId, eventId, fields: "id,status,recurringEventId,originalStartTime,recurrence" },
    })
  ).data ?? {}) as { recurringEventId?: string; originalStartTime?: When; recurrence?: string[] };

  const seriesId = occurrence.recurringEventId;
  if (!seriesId) {
    if (Array.isArray(occurrence.recurrence) && occurrence.recurrence.length > 0) {
      refuse(
        `this_and_following takes one occurrence's ID, and ${eventId} is the series ID; the series ID without this_and_following deletes every occurrence.`
      );
    }
    refuse(`this_and_following takes one occurrence of a repeating event, and ${eventId} does not repeat.`);
  }
  const cut = cutOf(occurrence.originalStartTime);
  if (!cut) refuse(`Google gave no original start for ${eventId}, so the series cannot be ended before it.`);

  const series = ((
    await client.api("calendar", "events", "get", { params: { calendarId, eventId: seriesId, fields: "id,recurrence,start" } })
  ).data ?? {}) as { recurrence?: string[]; start?: When };
  const first = cutOf(series.start);
  if (first && cut.ms <= first.ms) {
    refuse(
      `${eventId} is the series' first occurrence, so this and following is the whole series; the series ID, ${seriesId}, without this_and_following deletes it.`
    );
  }
  const trimmed = trimmedRecurrence(Array.isArray(series.recurrence) ? series.recurrence : [], cut, series.start?.timeZone);
  if ("why" in trimmed) {
    refuse(
      `the series' repeat rule cannot be ended before this occurrence safely, because ${trimmed.why}. The series is unchanged; calendar_update_event's recurrence on the series ID, ${seriesId}, sets the rule whole.`
    );
  }

  const result = await client.api("calendar", "events", "patch", {
    params: { calendarId, eventId: seriesId, sendUpdates: (args.send_updates as string) || "all", fields: "id,recurrence" },
    jsonBody: { recurrence: trimmed.lines },
  });
  const after = (result.data ?? {}) as { recurrence?: string[] };
  return {
    message: "This and following occurrences deleted.",
    series_id: seriesId,
    deleted_from: occurrence.originalStartTime?.date ?? occurrence.originalStartTime?.dateTime,
    recurrence: Array.isArray(after.recurrence) ? after.recurrence : trimmed.lines,
  };
}
