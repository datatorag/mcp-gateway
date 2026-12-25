import { ConnectorFaultError } from "../error-meta.js";
import { NotionApiError, type NotionClient } from "../notion-client.js";
import { notionId } from "../notion-id.js";
import { READ, type ToolDef } from "./annotations.js";
import { jsonResponse, type SizeCut } from "./response.js";

/* SCRUM-501: Notion AI meeting notes, listed by date with their summary and
 * notes, and the transcript only when asked.
 *
 * Notion's query (`POST /v1/blocks/meeting_notes/query`, version 2026-03-11)
 * answers `meeting_notes` blocks: a title, a status, the calendar event and
 * recording times, and three child block ids, one each for the AI summary,
 * the notes, and the transcript. It returns the notes the connection can read,
 * which is set by sharing, not by attendance: a note on a private page comes
 * back only once that page is shared with the connection, and a note with no
 * attendees comes back once shared (a live test, SCRUM-501). At most 50, with
 * `has_more` and no cursor. The text
 * of each part is read from its child block's children, so the transcript is
 * never fetched unless it is asked for.
 *
 * Notion names no separate field for action items. They are read from the
 * summary and notes: every to-do block, and every list item under a heading
 * that says "action item" or "next step". */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export const MEETING_NOTES_TOOL = "notion_list_meeting_notes";

/** Notion's own ceiling on one query. */
const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 10;
/** Notion's limit on one rich text content (its request limits). A title
 * filter past it is the caller's input, refused before sending, so a refusal
 * for its length is never recorded as the connector's fault. */
export const MAX_TITLE_CHARS = 2000;
/** The text of one answer, all notes together: like gmail_read_thread's
 * budget, the newest notes keep their text and the oldest are left out. */
export const DEFAULT_BODY_CHARS = 100_000;
const MAX_BODY_CHARS = 200_000;
/** Requests for block children in one call, all notes together. Notion allows
 * about three a second and the gateway gives a call a minute, so a call that
 * went on past this would likely be cut off with nothing; it answers with what
 * it read instead. Looking up attendees is not counted here. */
export const MAX_BLOCK_REQUESTS = 150;
/** How deep nested blocks are read under a summary, notes, or transcript. */
const MAX_DEPTH = 3;
/** Relative dates Notion's date filter accepts by name. */
const RELATIVE_DATES = ["today", "yesterday", "one_week_ago"] as const;

const DATE_WORDS = `a date as YYYY-MM-DD, or one of ${RELATIVE_DATES.join(", ")}`;

/** Notion's 400 when the workspace's plan does not include meeting notes in
 * the API, recognised by its shape, not by the product's name, which Notion
 * changes: "This endpoint requires a plan with AI meeting notes enabled."
 * (observed 2026-11-20), then "...requires a plan with Notetaker enabled."
 * (from 2026-12-03, SCRUM-521). Either half is enough: a plan required with
 * something enabled, or Notion's "upgrade your plan". */
export function isPlanRefusal(message: string): boolean {
  return /\brequires a (?:\w+ )?plan\b[^.]*\benabled\b/i.test(message) || /\bupgrade your plan\b/i.test(message);
}

export const NO_MEETING_NOTES_PLAN =
  "The connected Notion workspace's plan does not include API access to AI meeting notes: Notion answers that this query needs a plan with them enabled. Recording a meeting note in Notion is possible on more plans than reading it through the API.";

/** Any other 400: the query itself, which is ours to fix, not the user's. */
export const MEETING_QUERY_REFUSED =
  "Notion refused the meeting notes query as sent. This is a fault in the connector's query, not in the workspace.";

/** A query Notion refused for its shape (SCRUM-519): a connector fault, so the
 * error meta says the failure is ours, not the caller's. Its message carries
 * the query's shape, so the next refusal says which query it was. */
export class MeetingQueryRefusedError extends ConnectorFaultError {
  constructor(message: string) {
    super(message);
    this.name = "MeetingQueryRefusedError";
  }
}

/** The structure of a query, never its values: which property each filter
 * reads, with which operator and which kind of value, then the sort and the
 * limit. A title the user typed is not in it. */
function queryShape(query: Obj): string {
  const filter = isObj(query.filter) ? query.filter : {};
  const conditions = list(filter.filters)
    .filter(isObj)
    .map((c) => {
      const f = isObj(c.filter) ? c.filter : {};
      const v = isObj(f.value) ? f.value : {};
      const kind = isObj(v.value) ? `${str(v.type)} ${str(v.value.type)}` : str(v.type);
      return `${str(c.property)} ${str(f.operator)} ${kind}`;
    });
  const sort = list(query.sort)
    .filter(isObj)
    .map((s) => `${str(s.property)} ${str(s.direction)}`);
  return `filter ${str(filter.operator)}(${conditions.join(", ")}); sort ${sort.join(", ")}; limit ${query.limit}`;
}

export const meetingTools: ToolDef[] = [
  {
    name: MEETING_NOTES_TOOL,
    description:
      "Lists the Notion AI meeting notes the DataToRAG connection can read, the newest at the top, created on or after a date and optionally on or before another, and optionally only those whose title contains some text. " +
      "Each note carries its id, title, the meeting's start and end time, attendee_count, its status, the AI summary and the notes as text, and action_items: every to-do in the summary and notes with whether it is checked, and every list item under a heading that says action items or next steps. " +
      "A note on a private page comes back only once the page is shared with the connection. The transcript is left out unless include_transcript is true. " +
      "Attendee names are left out unless include_attendees is true: then each note also carries attendees by name and attendees_unnamed, how many could not be named. The workspace's member list is read once, then up to 100 attendees it does not hold are looked up one by one, and those Notion still gives no name for, such as some guests, are counted. " +
      `The text of one answer is held to max_body_chars together (default ${DEFAULT_BODY_CHARS.toLocaleString("en-US")}): when there is more, the oldest notes keep their title and times but not their text, and left_out lists their ids. ` +
      `Notion returns at most ${MAX_LIMIT} notes and no cursor; has_more true means more notes match than were returned, and a narrower date range reads the rest. ` +
      "A part the note does not have yet, such as the summary of a meeting not yet transcribed, is null; a part that exists with nothing in it is an empty string. Reading meeting notes through Notion's API needs a Notion plan with AI meeting notes enabled; a workspace whose plan lacks it answers with a sentence saying so.",
    inputSchema: {
      type: "object",
      properties: {
        since: {
          type: "string",
          description: `Notes created on or after this day: ${DATE_WORDS}. Default yesterday.`,
        },
        until: {
          type: "string",
          description: `Notes created on or before this day: ${DATE_WORDS}. Absent means up to now.`,
        },
        title: {
          type: "string",
          description: "Only notes whose title contains this text.",
        },
        include_transcript: {
          type: "boolean",
          description: "Whether each note carries its transcript as text. Default false.",
        },
        include_attendees: {
          type: "boolean",
          description:
            "Whether each note carries its attendees by name. Default false, in which case a note carries attendee_count only and no user is read.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_LIMIT,
          description: `How many notes, from 1 to ${MAX_LIMIT}. Default ${DEFAULT_LIMIT}.`,
        },
        max_body_chars: {
          type: "integer",
          minimum: 1000,
          maximum: MAX_BODY_CHARS,
          description: `The text of all notes in one answer, together, in characters. Default ${DEFAULT_BODY_CHARS.toLocaleString("en-US")}, at most ${MAX_BODY_CHARS.toLocaleString("en-US")}.`,
        },
      },
    },
    annotations: READ("List Notion meeting notes"),
  },
];

/** A date argument as Notion's date filter value, or a refusal in words. */
export function dateValue(arg: unknown, name: string): Obj {
  if (typeof arg !== "string" || arg.trim() === "") throw new Error(`${name} must be ${DATE_WORDS}.`);
  const v = arg.trim();
  if ((RELATIVE_DATES as readonly string[]).includes(v)) return { type: "relative", value: v };
  // A day that does not exist (2026-02-30) is not rolled forward to one
  // that does: it is refused here, so Notion never refuses it as our fault.
  const day = /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T00:00:00Z`) : NaN;
  if (!Number.isNaN(day) && new Date(day).toISOString().slice(0, 10) === v) {
    return { type: "exact", value: { type: "date", start_date: v } };
  }
  throw new Error(`${name} must be ${DATE_WORDS}; got "${v}".`);
}

/** An exact date value's day, for comparing two of them. */
const startDate = (v: Obj): string => (isObj(v.value) ? str(v.value.start_date) ?? "" : "");

/** The title argument as it is sent: trimmed, or "" for none. */
const titleArg = (args: Obj): string => (typeof args.title === "string" ? args.title.trim() : "");

/** The query body Notion is sent. */
export function meetingQuery(args: Obj): Obj {
  const since = dateValue(args.since ?? "yesterday", "since");
  const until = args.until !== undefined && args.until !== null && args.until !== "" ? dateValue(args.until, "until") : null;
  const filters: Obj[] = [{ property: "created_time", filter: { operator: "date_is_on_or_after", value: since } }];
  if (until) filters.push({ property: "created_time", filter: { operator: "date_is_on_or_before", value: until } });
  const title = titleArg(args);
  if (title.length > MAX_TITLE_CHARS) {
    throw new Error(`title is at most ${MAX_TITLE_CHARS.toLocaleString("en-US")} characters; got ${title.length.toLocaleString("en-US")}. Nothing was sent.`);
  }
  if (title !== "") {
    filters.push({
      property: "title",
      filter: { operator: "string_contains", value: { type: "exact", value: title } },
    });
  }
  if (since.type === "exact" && until?.type === "exact" && startDate(until) < startDate(since)) {
    throw new Error(`until (${startDate(until)}) is before since (${startDate(since)}); no note can match. Nothing was sent.`);
  }
  const limit = Number.isInteger(args.limit) ? Math.min(MAX_LIMIT, Math.max(1, args.limit as number)) : DEFAULT_LIMIT;
  return {
    // Notion takes only a combinator at the top, even around one filter:
    // a lone property filter is refused as "body.filter.operator should be
    // defined" (observed 2026-11-20).
    filter: { operator: "and", filters },
    sort: [{ property: "created_time", direction: "descending" }],
    limit,
  };
}

const richText = (v: unknown): string =>
  list(v)
    .map((t) => (isObj(t) ? str(t.plain_text) ?? "" : ""))
    .join("");

interface Line {
  text: string;
  /** A to-do's checked state, undefined for anything else. */
  done?: boolean;
  heading?: boolean;
  listItem?: boolean;
  depth: number;
}

/** One block as a line of text, or null for a block with no text. */
function blockLine(block: Obj, depth: number): Line | null {
  const type = str(block.type);
  if (!type) return null;
  const body = isObj(block[type]) ? (block[type] as Obj) : {};
  // Notion's rich text ends some lines with spaces; they are not content.
  const text = richText(body.rich_text).trimEnd();
  switch (type) {
    case "to_do":
      return { text, done: body.checked === true, depth };
    case "heading_1":
    case "heading_2":
    case "heading_3":
      return { text, heading: true, depth };
    case "bulleted_list_item":
    case "numbered_list_item":
      return { text, listItem: true, depth };
    case "paragraph":
    case "quote":
    case "callout":
    case "toggle":
      return text ? { text, depth } : null;
    default:
      return text ? { text, depth } : null;
  }
}

const lineText = (l: Line): string => {
  const indent = "  ".repeat(l.depth);
  if (l.done !== undefined) return `${indent}- [${l.done ? "x" : " "}] ${l.text}`;
  if (l.heading) return `${indent}## ${l.text}`;
  if (l.listItem) return `${indent}- ${l.text}`;
  return `${indent}${l.text}`;
};

const linesToText = (lines: Line[]): string => lines.map(lineText).join("\n");

type Stop = "size" | "requests";

/** Reads parts of notes as lines, for as long as there is room for their text
 * and requests left to spend. */
class PartReader {
  /** Requests for block children so far, all notes together. */
  requests = 0;

  constructor(private readonly client: NotionClient) {}

  /** Every block under `blockId`, depth first, at most `room` characters of
   * text. `stop` says why it is not all of it. The line that does not fit is
   * cut to what does, and nothing after it is asked for. */
  async read(blockId: string, room: number): Promise<{ lines: Line[]; stop: Stop | null }> {
    const lines: Line[] = [];
    let left = room;
    let stop: Stop | null = null;

    const add = (line: Line): void => {
      const size = lineText(line).length + (lines.length > 0 ? 1 : 0);
      if (size > left) {
        stop = "size";
        // Not between the two halves of one character, which strict JSON readers refuse.
        const text = line.text.slice(0, Math.max(0, line.text.length - (size - left))).replace(/[\uD800-\uDBFF]$/, "");
        if (text !== "") lines.push({ ...line, text });
        return;
      }
      left -= size;
      lines.push(line);
    };

    const under = async (id: string, depth: number): Promise<void> => {
      let cursor: string | undefined;
      do {
        if (this.requests >= MAX_BLOCK_REQUESTS) {
          stop = "requests";
          return;
        }
        this.requests++;
        const res = await this.client.get(`/v1/blocks/${notionId(id, "block_id")}/children`, { page_size: 100, start_cursor: cursor });
        for (const child of list(isObj(res) ? res.results : undefined)) {
          if (!isObj(child)) continue;
          const line = blockLine(child, depth);
          if (line) add(line);
          const childId = str(child.id);
          if (!stop && child.has_children === true && childId && depth + 1 < MAX_DEPTH) await under(childId, depth + 1);
          if (stop) return;
        }
        cursor = isObj(res) && res.has_more === true ? str(res.next_cursor) ?? undefined : undefined;
      } while (cursor);
    };
    await under(blockId, 0);
    return { lines, stop };
  }
}

/** Only the headings Notion AI uses for action items. A "to-do list" heading
 * is not one: a summary can list personal to-dos there and say they are not
 * action items (observed on a live note, 2026-11-20). */
const ACTION_HEADING = /\b(action items?|next steps?)\b/i;

/** To-dos anywhere, and list items under an action-items heading. */
export function actionItems(lines: Line[]): Array<{ text: string; done: boolean | null }> {
  const out: Array<{ text: string; done: boolean | null }> = [];
  let underActionHeading = false;
  for (const l of lines) {
    if (l.heading) {
      underActionHeading = ACTION_HEADING.test(l.text);
      continue;
    }
    if (l.done !== undefined) out.push({ text: l.text, done: l.done });
    else if (underActionHeading && l.listItem) out.push({ text: l.text, done: null });
  }
  return out.filter((a) => a.text.trim() !== "");
}

/** Pages of the workspace's user list read to name attendees, 100 users a
 * page: one call names everyone it holds, so a note with many attendees
 * costs at most this many requests, not one per attendee. */
export const MAX_USER_PAGES = 3;

/** The workspace's people by id, read once per call and only when a note has
 * attendees. Guests and anyone past the pages read are not in it. */
async function workspaceNames(client: NotionClient): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_USER_PAGES; page++) {
    let res: unknown;
    try {
      res = await client.get("/v1/users", { page_size: 100, start_cursor: cursor });
    } catch {
      // Without the list, attendees are counted as unnamed.
      break;
    }
    for (const user of list(isObj(res) ? res.results : undefined)) {
      if (isObj(user) && typeof user.id === "string" && typeof user.name === "string" && user.name !== "") {
        names.set(bare(user.id), user.name);
      }
    }
    cursor = isObj(res) && res.has_more === true ? str(res.next_cursor) ?? undefined : undefined;
    if (!cursor) break;
  }
  return names;
}

/** Attendees the list did not hold, looked up one by one, at most this many
 * per call and this many at a time. A large workspace has more members than
 * the pages read; past the cap, an attendee is counted as unnamed. */
export const MAX_USER_LOOKUPS = 100;
const LOOKUP_CONCURRENCY = 5;

const bare = (id: string) => id.replace(/-/g, "").toLowerCase();

/** Every attendee of every note named once: the user list first, then a
 * capped, concurrent lookup of each attendee it did not hold. Ids Notion
 * will not name stay out of the map. */
export async function attendeeDirectory(client: NotionClient, ids: string[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.map(bare))];
  if (wanted.length === 0) return new Map();
  const names = await workspaceNames(client);
  const missing = wanted.filter((id) => !names.has(id)).slice(0, MAX_USER_LOOKUPS);
  let next = 0;
  const worker = async () => {
    while (next < missing.length) {
      const id = missing[next++];
      try {
        const user = await client.get(`/v1/users/${notionId(id, "user_id")}`);
        if (isObj(user) && typeof user.name === "string" && user.name !== "") names.set(id, user.name);
      } catch {
        // A user the connection cannot read stays unnamed.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, missing.length) }, worker));
  return names;
}

/** An attendee list as names, and how many attendees Notion gave no name
 * for. An id is never put among the names, where it would read as one. */
function namedAttendees(ids: string[], names: Map<string, string>): { attendees: string[]; attendees_unnamed: number } {
  const attendees: string[] = [];
  let unnamed = 0;
  for (const id of ids) {
    const name = names.get(bare(id));
    if (name) attendees.push(name);
    else unnamed++;
  }
  return { attendees, attendees_unnamed: unnamed };
}

interface NoteOut {
  id: string;
  title: string;
  status: string | null;
  meeting_start: string | null;
  meeting_end: string | null;
  created_time: string | null;
  attendee_count: number;
  /** Only with include_attendees. */
  attendees?: string[];
  attendees_unnamed?: number;
  summary: string | null;
  notes: string | null;
  action_items: Array<{ text: string; done: boolean | null }>;
  transcript?: string | null;
  /** Only when the note's text is not all here: the parts that are cut or
   * were not reached, and why. */
  cut?: { parts: string[]; reason: string };
}

export async function handleMeetingNotes(client: NotionClient, _name: string, args: Obj) {
  const budget = Number.isInteger(args.max_body_chars)
    ? Math.min(MAX_BODY_CHARS, Math.max(1000, args.max_body_chars as number))
    : DEFAULT_BODY_CHARS;
  const withTranscript = args.include_transcript === true;
  const withAttendees = args.include_attendees === true;

  const query = meetingQuery(args);
  let res: unknown;
  try {
    res = await client.post("/v1/blocks/meeting_notes/query", query);
  } catch (err) {
    if (err instanceof NotionApiError && err.status === 400) {
      if (isPlanRefusal(err.message)) throw new Error(`${NO_MEETING_NOTES_PLAN} Notion said: ${err.message}`);
      // Notion's words may echo the value it refused; the title is the
      // caller's text and stays out of the message, as it does from the shape.
      const title = titleArg(args);
      const said = title ? err.message.split(title).join("[title]") : err.message;
      throw new MeetingQueryRefusedError(`${MEETING_QUERY_REFUSED} Notion said: ${said} The query sent: ${queryShape(query)}.`);
    }
    throw err;
  }

  const blocks = list(isObj(res) ? res.results : undefined).filter(isObj);
  // Every note's attendees named in one pass, before the notes are read.
  const attendeeIds = (block: Obj): string[] => {
    const m = isObj(block.meeting_notes) ? block.meeting_notes : {};
    const event = isObj(m.calendar_event) ? m.calendar_event : {};
    return list(event.attendees).filter((x): x is string => typeof x === "string");
  };
  // No user is read unless names were asked for.
  const users = withAttendees ? await attendeeDirectory(client, blocks.flatMap(attendeeIds)) : new Map<string, string>();
  const results: NoteOut[] = [];
  const leftOut: string[] = [];
  const reader = new PartReader(client);
  let used = 0;
  /** Set once the requests are spent: no later note is read. */
  let spent = false;
  /** Set when a note is left out because its text does not fit. */
  let outOfRoom = false;
  const outOfRequests = `reading stops after ${MAX_BLOCK_REQUESTS} requests to Notion in one call`;
  const limit = `max_body_chars (${budget.toLocaleString("en-US")})`;

  // Newest first, as asked of Notion, so the budget keeps the newest text.
  for (const block of blocks) {
    const m = isObj(block.meeting_notes) ? block.meeting_notes : {};
    const children = isObj(m.children) ? m.children : {};
    const event = isObj(m.calendar_event) ? m.calendar_event : {};
    const recording = isObj(m.recording) ? m.recording : {};
    const id = str(block.id) ?? "";
    const ids = attendeeIds(block);
    const note: NoteOut = {
      id,
      title: richText(m.title),
      status: str(m.status),
      meeting_start: str(event.start_time) ?? str(recording.start_time),
      meeting_end: str(event.end_time) ?? str(recording.end_time),
      created_time: str(block.created_time),
      attendee_count: ids.length,
      ...(withAttendees ? namedAttendees(ids, users) : {}),
      summary: null,
      notes: null,
      action_items: [],
      ...(withTranscript ? { transcript: null } : {}),
    };

    if (used < budget && !spent) {
      const parts = [
        { name: "summary" as const, id: str(children.summary_block_id) },
        { name: "notes" as const, id: str(children.notes_block_id) },
        ...(withTranscript ? [{ name: "transcript" as const, id: str(children.transcript_block_id) }] : []),
      ].filter((p): p is typeof p & { id: string } => p.id !== null);
      const requestsBefore = reader.requests;
      let size = 0;
      let stop: Stop | null = null;
      const cutParts: string[] = [];
      for (const part of parts) {
        if (stop === null) {
          const read = await reader.read(part.id, budget - used - size);
          stop = read.stop;
          const text = linesToText(read.lines);
          // A part that stopped before its first line was not read, which is
          // not the same as one with nothing in it.
          note[part.name] = stop !== null && text === "" ? null : text;
          size += text.length;
          // Each part on its own: a heading in the summary says nothing about the notes.
          if (part.name !== "transcript") note.action_items.push(...actionItems(read.lines));
        }
        if (stop !== null) cutParts.push(part.name);
      }
      spent = stop === "requests";
      if (stop !== null && used > 0) {
        // Not all of it can be here, and a newer note has text: this one
        // keeps its title and times only.
        note.summary = null;
        note.notes = null;
        note.action_items = [];
        if (withTranscript) note.transcript = null;
        leftOut.push(id);
        if (!spent) outOfRoom = true;
      } else {
        used += size;
        if (stop !== null) {
          // Each says what gets the rest, or that this tool cannot.
          let why: string;
          if (stop === "requests") {
            why =
              requestsBefore > 0
                ? `${outOfRequests}, and other notes used some of them; a narrower date range or a title leaves more for this one`
                : `${outOfRequests}, and this note used them all, so the rest of it can only be read in Notion`;
          } else if (budget < MAX_BODY_CHARS) {
            why = `the text of one answer is held to ${limit}; set max_body_chars higher, up to ${MAX_BODY_CHARS.toLocaleString("en-US")}, for more`;
          } else {
            why = `the text of one answer is held to ${limit}, the most one call returns, so the rest of it can only be read in Notion`;
          }
          note.cut = { parts: cutParts, reason: `These parts are cut short or missing: ${why}.` };
        }
      }
    } else {
      leftOut.push(id);
      if (!spent) outOfRoom = true;
    }
    results.push(note);
  }

  // max_body_chars holds the text of every note, so text alone stays far
  // under the size limit of one answer. The same text as JSON can still pass
  // it: escapes are longer than what they stand for, and a to-do is written
  // again as an action item. Then the notes that fit are kept. They are the
  // newest, so the notes left out are the oldest; when not even the newest
  // fits, a smaller max_body_chars is what shortens it.
  const sizeCut: SizeCut = {
    list: (kept) =>
      kept > 0
        ? "The notes left out are the oldest of those matched; a narrower date range (since and until) or a title reads them."
        : `The newest note alone is over the limit as JSON, though its text is inside ${limit}. A smaller max_body_chars holds its text to less.${withTranscript ? " A call without include_transcript leaves its transcript out." : ""}`,
  };
  return jsonResponse({
    results,
    has_more: isObj(res) && res.has_more === true,
    // Notion's meeting notes query has no cursor; the field keeps the list shape.
    next_cursor: null,
    ...(leftOut.length > 0
      ? {
          left_out: leftOut,
          left_out_reason: `The text of these notes ${[
            ...(outOfRoom ? [`did not fit in ${limit}`] : []),
            ...(spent ? [`was not read in full, since ${outOfRequests}`] : []),
          ].join(", or ")}; a narrower date range or a title reads them.`,
        }
      : {}),
    ...(results.length === 0
      ? { note: "No meeting notes matched. A note comes back only when the connection can read it: one on a private page needs that page shared with the DataToRAG connection." }
      : {}),
  }, sizeCut);
}
