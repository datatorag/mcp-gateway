import { afterEach, describe, expect, it, vi } from "vitest";
import { NotionClient } from "../notion-client.js";
import { fakeFetch } from "../fixtures/fake-fetch.js";
import {
  NOTES_NEW,
  NOTES_NEW_CHILDREN,
  NOTES_OLD,
  NOTES_OLD_CHILDREN,
  NOTE_OLD,
  QUERY_ANSWER,
  SUMMARY_NEW,
  SUMMARY_NEW_CHILDREN,
  SUMMARY_OLD,
  SUMMARY_OLD_CHILDREN,
  TRANSCRIPT_NEW,
  TRANSCRIPT_NEW_CHILDREN,
  SUMMARY_LIKE_REAL,
  SUMMARY_WITH_TODO_LIST,
  USER,
  USERS_LIST,
  children,
} from "../fixtures/meeting-notes-documented.js";
import {
  MAX_BLOCK_REQUESTS,
  MAX_TITLE_CHARS,
  MAX_USER_LOOKUPS,
  MEETING_NOTES_TOOL,
  MEETING_QUERY_REFUSED,
  MeetingQueryRefusedError,
  NO_MEETING_NOTES_PLAN,
  isPlanRefusal,
  dateValue,
  handleMeetingNotes,
  meetingQuery,
} from "./notion-meetings.js";
import { errorMetaFor } from "../error-meta.js";

/* SCRUM-501: the meeting notes list, through the real client against a
 * stubbed fetch, on answers shaped from Notion's reference. */

const TOKEN = "fixture-bearer-not-a-real-token";
const client = () => new NotionClient({ accessToken: TOKEN }).forTool(true);
const ok = (body: unknown) => ({ status: 200, body });

afterEach(() => vi.unstubAllGlobals());

async function call(args: Record<string, unknown>) {
  const res = await handleMeetingNotes(client(), MEETING_NOTES_TOOL, args);
  return JSON.parse(res.content[0].text);
}

describe("the query Notion is sent", () => {
  it("defaults to notes since yesterday, the newest at the top, ten of them", () => {
    // A lone filter still goes inside a combinator: Notion refuses one at the top.
    expect(meetingQuery({})).toEqual({
      filter: {
        operator: "and",
        filters: [{ property: "created_time", filter: { operator: "date_is_on_or_after", value: { type: "relative", value: "yesterday" } } }],
      },
      sort: [{ property: "created_time", direction: "descending" }],
      limit: 10,
    });
  });

  it("joins a date range and a title with and", () => {
    const q = meetingQuery({ since: "2026-11-01", until: "2026-11-15", title: " planning ", limit: 99 });
    expect(q.limit).toBe(50);
    expect(q.filter).toEqual({
      operator: "and",
      filters: [
        { property: "created_time", filter: { operator: "date_is_on_or_after", value: { type: "exact", value: { type: "date", start_date: "2026-11-01" } } } },
        { property: "created_time", filter: { operator: "date_is_on_or_before", value: { type: "exact", value: { type: "date", start_date: "2026-11-15" } } } },
        { property: "title", filter: { operator: "string_contains", value: { type: "exact", value: "planning" } } },
      ],
    });
  });

  it("refuses an until before since, in words, and sends nothing (SCRUM-519)", async () => {
    const { sent } = fakeFetch([]);
    await expect(handleMeetingNotes(client(), MEETING_NOTES_TOOL, { since: "2026-11-30", until: "2026-11-01" })).rejects.toThrow(
      /until \(2026-11-01\) is before since \(2026-11-30\).*Nothing was sent/
    );
    expect(sent).toEqual([]);
    // The same day both ways is a range of one day, not a refusal.
    expect(() => meetingQuery({ since: "2026-11-30", until: "2026-11-30" })).not.toThrow();
  });

  it("refuses a date it cannot send, in words", () => {
    expect(() => dateValue("last tuesday", "since")).toThrow(/since must be a date as YYYY-MM-DD/);
    expect(() => dateValue("2026-13-45", "until")).toThrow(/until must be/);
    expect(dateValue("one_week_ago", "since")).toEqual({ type: "relative", value: "one_week_ago" });
  });

  it("refuses a day that does not exist rather than rolling it forward (SCRUM-519)", () => {
    expect(() => dateValue("2026-02-30", "since")).toThrow(/since must be .*got "2026-02-30"/);
    expect(() => dateValue("2026-04-31", "until")).toThrow(/until must be/);
    expect(dateValue("2028-02-29", "since")).toEqual({ type: "exact", value: { type: "date", start_date: "2028-02-29" } });
  });

  it("refuses a title longer than Notion takes, in words, and sends nothing (SCRUM-519)", async () => {
    const { sent } = fakeFetch([]);
    await expect(handleMeetingNotes(client(), MEETING_NOTES_TOOL, { title: "a".repeat(MAX_TITLE_CHARS + 1) })).rejects.toThrow(
      /title is at most 2,000 characters; got 2,001\. Nothing was sent/
    );
    expect(sent).toEqual([]);
    expect(() => meetingQuery({ title: ` ${"a".repeat(MAX_TITLE_CHARS)} ` })).not.toThrow();
  });
});

describe("the answer", () => {
  it("carries the summary, notes, attendees, and action items, and never fetches the transcript unless asked", async () => {
    const f = fakeFetch([
      ok(QUERY_ANSWER),
      ok(SUMMARY_NEW_CHILDREN),
      ok(NOTES_NEW_CHILDREN),
      ok(SUMMARY_OLD_CHILDREN),
      ok(NOTES_OLD_CHILDREN),
    ]);
    const out = await call({});
    expect(f.sent[0]).toMatchObject({ method: "POST", url: new URL("https://api.notion.com/v1/blocks/meeting_notes/query") });
    expect(f.sent.some((r) => r.url.pathname.includes(TRANSCRIPT_NEW))).toBe(false);
    // One read of the workspace's user list names every attendee of every note.
    // Names are not asked for, so no user is read.
    expect(f.sent.some((r) => r.url.pathname.startsWith("/v1/users"))).toBe(false);

    const [first, second] = out.results;
    expect(first).toMatchObject({
      title: "Sprint planning",
      status: "notes_ready",
      meeting_start: "2026-11-19T10:00:00.000Z",
      meeting_end: "2026-11-19T10:30:00.000Z",
      attendee_count: 1,
      notes: "- Scope is fixed for this sprint",
      action_items: [
        { text: "Ada drafts the release notes", done: null },
        { text: "Ben books the demo", done: false },
      ],
    });
    expect(first.summary).toContain("The team agreed the release scope.");
    expect(first.summary).toContain("- [ ] Ben books the demo");
    expect(first).not.toHaveProperty("transcript");
    expect(first).not.toHaveProperty("attendees");
    expect(first).not.toHaveProperty("attendees_unnamed");
    expect(second.title).toBe("Weekly sync");
    expect(out).toMatchObject({ has_more: false, next_cursor: null });
    expect(out).not.toHaveProperty("left_out");
  });

  it("in a summary laid out as a real one, the action items are its to-dos and nothing under the other headings", async () => {
    fakeFetch([ok({ ...QUERY_ANSWER, results: [QUERY_ANSWER.results[0]] }), ok(SUMMARY_LIKE_REAL), ok(children())]);
    const out = await call({});
    expect(out.results[0].action_items).toEqual([
      { text: "Test User: get the test running", done: false },
      { text: "Test User: show the output", done: true },
    ]);
    expect(out.results[0].summary).toContain("## Open Questions");
    expect(out.results[0].notes).toBe("");
  });

  it("a to-do list heading is not an action-items heading, and item text has no trailing spaces", async () => {
    fakeFetch([ok({ ...QUERY_ANSWER, results: [QUERY_ANSWER.results[0]] }), ok(SUMMARY_WITH_TODO_LIST), ok(children())]);
    const out = await call({});
    expect(out.results[0].action_items).toEqual([{ text: "Test User: send the agenda", done: false }]);
    expect(out.results[0].summary).toContain("- [ ] Test User: send the agenda\n");
    expect(out.results[0].summary).not.toMatch(/ \n/);
  });

  it("reads the transcript when asked", async () => {
    fakeFetch([
      ok({ ...QUERY_ANSWER, results: [QUERY_ANSWER.results[0]] }),
      ok(SUMMARY_NEW_CHILDREN),
      ok(NOTES_NEW_CHILDREN),
      ok(TRANSCRIPT_NEW_CHILDREN),
    ]);
    const out = await call({ include_transcript: true });
    expect(out.results[0].transcript).toBe("Ada: shall we start?");
  });

  it("over the budget, the older note keeps its title and times and is listed in left_out", async () => {
    const f = fakeFetch([
      ok(QUERY_ANSWER),
      ok(SUMMARY_NEW_CHILDREN),
      ok(NOTES_NEW_CHILDREN),
      ok(SUMMARY_OLD_CHILDREN),
      // Its summary alone does not fit, so its notes are not asked for.
    ]);
    const out = await call({ max_body_chars: 1000 });
    expect(out.left_out).toEqual([NOTE_OLD]);
    expect(out.left_out_reason).toMatch(/did not fit in max_body_chars \(1,000\)/);
    expect(out.results[1]).toMatchObject({ title: "Weekly sync", summary: null, notes: null, action_items: [] });
    expect(out.results[0].summary).not.toBeNull();
    expect(f.pending()).toBe(0);
  });

  it("a note still being summarized comes back with its status", async () => {
    const pending = structuredClone(QUERY_ANSWER.results[0]);
    pending.meeting_notes.status = "summary_in_progress";
    fakeFetch([ok({ results: [pending], has_more: true }), ok(children()), ok(children())]);
    const out = await call({});
    expect(out.results[0]).toMatchObject({ status: "summary_in_progress", summary: "", action_items: [] });
    expect(out.has_more).toBe(true);
  });

  it("no notes at all says whose notes are listed", async () => {
    fakeFetch([ok({ results: [], has_more: false })]);
    const out = await call({ since: "today" });
    expect(out.results).toEqual([]);
    expect(out.note).toMatch(/shared with the DataToRAG connection/);
  });

  it("a workspace whose plan lacks AI meeting notes answers with a sentence about the plan", async () => {
    // Notion's words, observed on the test workspace on 2026-11-20.
    const message =
      "This endpoint requires a plan with AI meeting notes enabled. Please upgrade your plan to use this feature: https://www.notion.com/pricing";
    fakeFetch([{ status: 400, body: { object: "error", status: 400, code: "validation_error", message } }]);
    const err = await handleMeetingNotes(client(), MEETING_NOTES_TOOL, {}).then(
      () => null,
      (e: unknown) => e
    );
    expect((err as Error).message).toContain(NO_MEETING_NOTES_PLAN);
    // An answer about the workspace, not a fault of the connector (SCRUM-519).
    expect(err).not.toBeInstanceOf(MeetingQueryRefusedError);
    expect(errorMetaFor(err)).toEqual({ kind: "refused" });
  });

  /* SCRUM-521: Notion renamed the product in its plan refusal, and the old
   * match took the new words for a fault in our query. A plan refusal is
   * recognised by its shape, so a name Notion has not used yet still reads as
   * a plan refusal, and a 400 that is not about the plan still does not. */
  it.each([
    ["the wording observed 2026-11-20", "This endpoint requires a plan with AI meeting notes enabled. Please upgrade your plan to use this feature: https://www.notion.com/pricing"],
    ["the wording from 2026-12-03", "This endpoint requires a plan with Notetaker enabled. Please upgrade your plan to use this feature: https://www.notion.com/pricing"],
    ["a name Notion has not used yet", "This endpoint requires a plan with Meeting Copilot enabled."],
    ["only the upgrade sentence", "Please upgrade your plan to use this feature."],
  ])("a plan refusal in %s is about the workspace's plan, not our query", async (_label, message) => {
    fakeFetch([{ status: 400, body: { object: "error", status: 400, code: "validation_error", message } }]);
    const err = await handleMeetingNotes(client(), MEETING_NOTES_TOOL, {}).then(
      () => null,
      (e: unknown) => e
    );
    expect((err as Error).message).toContain(NO_MEETING_NOTES_PLAN);
    expect(err).not.toBeInstanceOf(MeetingQueryRefusedError);
    expect(errorMetaFor(err)).toEqual({ kind: "refused" });
  });

  it.each([
    "body failed validation: body.filter.operator should be defined, instead was `undefined`.",
    "The tool call was rejected because the request is invalid.",
    "body.filter.plan should be a string, instead was `1`.",
  ])("a 400 that is not about the plan is still the query's fault: %s", (message) => {
    expect(isPlanRefusal(message)).toBe(false);
  });

  it("a query Notion refuses for its shape says the fault is the query, not the workspace", async () => {
    const message = "body failed validation: body.filter.operator should be defined, instead was `undefined`.";
    fakeFetch([{ status: 400, body: { object: "error", status: 400, code: "validation_error", message } }]);
    const said = await handleMeetingNotes(client(), MEETING_NOTES_TOOL, {}).then(
      () => "",
      (e: Error) => e.message
    );
    expect(said).toContain(MEETING_QUERY_REFUSED);
    expect(said).toContain("body.filter.operator should be defined");
    expect(said).not.toContain(NO_MEETING_NOTES_PLAN);
  });

  it("a refused query is recorded as the connector's fault and names the query's shape, never the title text (SCRUM-519)", async () => {
    const message = "The tool call was rejected because the request is invalid.";
    fakeFetch([{ status: 400, body: { object: "error", status: 400, code: "validation_error", message } }]);
    const err = await handleMeetingNotes(client(), MEETING_NOTES_TOOL, {
      since: "one_week_ago",
      until: "2026-11-30",
      title: "Quarterly board review",
      limit: 20,
    }).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(MeetingQueryRefusedError);
    // A 400 the connector caused is not the caller's bad input.
    expect(errorMetaFor(err)).toEqual({ kind: "crash" });
    const said = (err as Error).message;
    expect(said).toContain(MEETING_QUERY_REFUSED);
    expect(said).toContain(message);
    expect(said).toContain(
      "The query sent: filter and(created_time date_is_on_or_after relative, created_time date_is_on_or_before exact date, title string_contains exact); sort created_time descending; limit 20."
    );
    expect(said).not.toContain("Quarterly");
  });

  it("a refusal that echoes the title keeps the title out of the message (SCRUM-519)", async () => {
    const message = "body.filter.filters[1].filter.value.value is invalid, instead was `Quarterly board review`.";
    fakeFetch([{ status: 400, body: { object: "error", status: 400, code: "validation_error", message } }]);
    const said = await handleMeetingNotes(client(), MEETING_NOTES_TOOL, { title: "  Quarterly board review " }).then(
      () => "",
      (e: Error) => e.message
    );
    expect(said).toContain("instead was `[title]`");
    expect(said).not.toContain("Quarterly");
  });
});

/** A stubbed fetch that answers by path, for requests sent concurrently.
 * Records every request and the most requests in flight at once. */
function routedFetch(route: (path: string) => { status: number; body: unknown }) {
  const sent: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      sent.push(url.pathname);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      const { status, body } = route(url.pathname);
      return new Response(JSON.stringify(body), { status });
    })
  );
  return { sent, maxInFlight: () => maxInFlight };
}

const guest = (i: number) => `99999999-0000-4000-8000-${String(i).padStart(12, "0")}`;
const note = (attendees: string[], id = QUERY_ANSWER.results[0].id) => {
  const n = structuredClone(QUERY_ANSWER.results[0]);
  n.id = id;
  n.meeting_notes.calendar_event.attendees = attendees;
  return n;
};
const empty = { results: [], has_more: false, next_cursor: null };

describe("the budget, while the text is being read", () => {
  const para = (text: string) => ({ id: "x", type: "paragraph", has_children: false, paragraph: { rich_text: [{ plain_text: text }] } });
  const pageOf = (texts: string[], next?: string) => ok({ results: texts.map(para), has_more: next !== undefined, next_cursor: next ?? null });
  const one = ok({ ...QUERY_ANSWER, results: [QUERY_ANSWER.results[0]] });
  const textOf = (n: { summary: string | null; notes: string | null; transcript?: string | null }) =>
    (n.summary ?? "").length + (n.notes ?? "").length + (n.transcript ?? "").length;

  it("a first note over the budget is cut to it, says which part, and its transcript is not read to the end", async () => {
    // The transcript has more pages; asking for the second would find no answer here.
    const f = fakeFetch([one, pageOf(["s".repeat(300)]), pageOf(["n".repeat(300)]), pageOf(["a".repeat(250), "b".repeat(250)], "more")]);
    const out = await call({ include_transcript: true, max_body_chars: 1000 });
    const [note] = out.results;
    expect(textOf(note)).toBe(1000);
    expect(note.summary).toBe("s".repeat(300));
    expect(note.notes).toBe("n".repeat(300));
    expect(note.transcript).toBe(`${"a".repeat(250)}\n${"b".repeat(149)}`);
    expect(note.cut).toEqual({
      parts: ["transcript"],
      reason:
        "These parts are cut short or missing: the text of one answer is held to max_body_chars (1,000); set max_body_chars higher, up to 200,000, for more.",
    });
    expect(out.left_out).toBeUndefined();
    expect(f.pending()).toBe(0);
  });

  it("at the highest max_body_chars, the cut does not say to raise it", async () => {
    fakeFetch([one, pageOf(["s".repeat(200_001)])]);
    const [note] = (await call({ max_body_chars: 200_000 })).results;
    expect(note.summary).toHaveLength(200_000);
    expect(note.cut.reason).toMatch(/the most one call returns, so the rest of it can only be read in Notion/);
    expect(note.cut.reason).not.toMatch(/higher/);
  });

  it("does not cut between the two halves of one character", async () => {
    fakeFetch([one, pageOf([`${"s".repeat(999)}\u{1F600}`])]);
    const [note] = (await call({ max_body_chars: 1000 })).results;
    expect(note.summary).toBe("s".repeat(999));
  });

  it("a part never reached is named as cut, and is not an empty part", async () => {
    fakeFetch([one, pageOf(["s".repeat(5000)])]);
    const [note] = (await call({ include_transcript: true, max_body_chars: 1000 })).results;
    expect(note.summary).toHaveLength(1000);
    expect([note.notes, note.transcript]).toEqual([null, null]);
    expect(note.cut.parts).toEqual(["summary", "notes", "transcript"]);
  });

  it("a first note that is exactly the budget is whole", async () => {
    fakeFetch([one, pageOf(["s".repeat(400)]), pageOf(["n".repeat(598), "n"])]);
    const [note] = (await call({ max_body_chars: 1000 })).results;
    expect(textOf(note)).toBe(1000);
    expect(note.cut).toBeUndefined();
  });

  it("an older note that does not fit is left out as soon as it is over, without reading its other pages", async () => {
    const f = fakeFetch([ok(QUERY_ANSWER), pageOf(["s".repeat(600)]), pageOf(["n"]), pageOf(["o".repeat(600)], "more")]);
    const out = await call({ max_body_chars: 1000 });
    expect(out.left_out).toEqual([NOTE_OLD]);
    expect(out.results[1]).toMatchObject({ summary: null, notes: null, action_items: [] });
    expect(out.results[1].cut).toBeUndefined();
    expect(f.pending()).toBe(0);
  });

  it("a newer note with nothing in it does not push out one that is over the budget", async () => {
    fakeFetch([ok(QUERY_ANSWER), pageOf([]), pageOf([]), pageOf(["o".repeat(5000)])]);
    const out = await call({ max_body_chars: 1000 });
    expect(out.results[0].summary).toBe("");
    expect(out.results[1].summary).toHaveLength(1000);
    expect(out.left_out).toBeUndefined();
  });

  it("stops at the cap on block requests, and says that is why", async () => {
    let n = 0;
    const f = fakeFetch([one, ...Array.from({ length: MAX_BLOCK_REQUESTS }, () => pageOf(["line"], `c${++n}`))]);
    const out = await call({});
    expect(f.pending()).toBe(0);
    const [note] = out.results;
    expect(note.summary.split("\n")).toHaveLength(MAX_BLOCK_REQUESTS);
    expect(note.cut).toEqual({
      parts: ["summary", "notes"],
      reason: expect.stringMatching(new RegExp(`${MAX_BLOCK_REQUESTS} requests.*this note used them all, so the rest of it can only be read in Notion`)),
    });
  });

  it("when newer notes with no text used some of the requests, the cut says what leaves more", async () => {
    let n = 0;
    fakeFetch([ok(QUERY_ANSWER), pageOf([]), pageOf([]), ...Array.from({ length: MAX_BLOCK_REQUESTS - 2 }, () => pageOf(["l"], `c${++n}`))]);
    const out = await call({});
    expect(out.results[1].cut.reason).toMatch(/a narrower date range or a title leaves more for this one/);
  });

  it("past the cap an older note is left out, for that reason", async () => {
    let n = 0;
    fakeFetch([ok(QUERY_ANSWER), ...Array.from({ length: MAX_BLOCK_REQUESTS - 2 }, (_, i) => pageOf(["l"], i < MAX_BLOCK_REQUESTS - 3 ? `c${++n}` : undefined)), pageOf(["n"]), pageOf(["old"])]);
    const out = await call({});
    expect(out.left_out).toEqual([NOTE_OLD]);
    expect(out.left_out_reason).toMatch(new RegExp(`${MAX_BLOCK_REQUESTS} requests`));
    expect(out.left_out_reason).not.toMatch(/did not fit/);
  });
});

describe("attendees", () => {
  it("those the user list does not hold are looked up one by one, concurrently, and named", async () => {
    const guests = Array.from({ length: 40 }, (_, i) => guest(i));
    const f = routedFetch((path) => {
      if (path === "/v1/blocks/meeting_notes/query") return { status: 200, body: { results: [note([USER.id, ...guests])], has_more: false } };
      if (path === "/v1/users") return { status: 200, body: USERS_LIST };
      if (path.startsWith("/v1/users/")) return { status: 200, body: { object: "user", id: path.slice(10), type: "person", name: `Member ${path.slice(-2)}` } };
      return { status: 200, body: empty };
    });
    const out = await call({ include_attendees: true });
    expect(out.results[0].attendees).toHaveLength(41);
    expect(out.results[0].attendees_unnamed).toBe(0);
    expect(f.sent.filter((p) => p === "/v1/users")).toHaveLength(1);
    expect(f.sent.filter((p) => p.startsWith("/v1/users/"))).toHaveLength(40);
    expect(f.maxInFlight()).toBeGreaterThan(1);
    expect(f.maxInFlight()).toBeLessThanOrEqual(5);
  });

  it("past the cap of lookups, and where Notion gives no name, an attendee is counted, never listed by id", async () => {
    const guests = Array.from({ length: MAX_USER_LOOKUPS + 20 }, (_, i) => guest(i));
    const f = routedFetch((path) => {
      if (path === "/v1/blocks/meeting_notes/query") return { status: 200, body: { results: [note(guests)], has_more: false } };
      if (path === "/v1/users") return { status: 200, body: USERS_LIST };
      // Every tenth lookup is someone Notion will not name.
      if (path.startsWith("/v1/users/")) {
        const n = Number(path.slice(-2));
        return n % 10 === 0 ? { status: 404, body: { object: "error", status: 404, code: "object_not_found", message: "no" } } : { status: 200, body: { object: "user", name: `Member ${n}` } };
      }
      return { status: 200, body: empty };
    });
    const out = await call({ include_attendees: true });
    expect(f.sent.filter((p) => p.startsWith("/v1/users/"))).toHaveLength(MAX_USER_LOOKUPS);
    const named = out.results[0].attendees.length;
    expect(named + out.results[0].attendees_unnamed).toBe(MAX_USER_LOOKUPS + 20);
    expect(out.results[0].attendees_unnamed).toBeGreaterThanOrEqual(20);
    expect(JSON.stringify(out.results[0].attendees)).not.toMatch(/[0-9a-f]{8}-/);
  });

  it("an attendee of two notes is looked up once", async () => {
    const shared = guest(7);
    const f = routedFetch((path) => {
      if (path === "/v1/blocks/meeting_notes/query") {
        return { status: 200, body: { results: [note([shared]), note([shared, USER.id], NOTE_OLD)], has_more: false } };
      }
      if (path === "/v1/users") return { status: 200, body: USERS_LIST };
      if (path.startsWith("/v1/users/")) return { status: 200, body: { object: "user", name: "Guest Seven" } };
      return { status: 200, body: empty };
    });
    const out = await call({ include_attendees: true });
    expect(f.sent.filter((p) => p.startsWith("/v1/users/"))).toHaveLength(1);
    expect(out.results[0].attendees).toEqual(["Guest Seven"]);
    expect(out.results[1].attendees).toEqual(["Guest Seven", "Ada Example"]);
  });

  it("by default a note carries its attendee count and no user is read, however many attend", async () => {
    const many = Array.from({ length: 90 }, (_, i) => guest(i));
    const f = routedFetch((path) =>
      path === "/v1/blocks/meeting_notes/query" ? { status: 200, body: { results: [note(many)], has_more: false } } : { status: 200, body: empty }
    );
    const out = await call({});
    expect(f.sent.some((p) => p.startsWith("/v1/users"))).toBe(false);
    expect(out.results[0].attendee_count).toBe(90);
    expect(out.results[0]).not.toHaveProperty("attendees");
  });

  it("a note with no attendees reads no user list, even when names are asked for", async () => {
    const f = routedFetch((path) =>
      path === "/v1/blocks/meeting_notes/query" ? { status: 200, body: { results: [note([])], has_more: false } } : { status: 200, body: empty }
    );
    const out = await call({ include_attendees: true });
    expect(f.sent.some((p) => p.startsWith("/v1/users"))).toBe(false);
    expect(out.results[0]).toMatchObject({ attendee_count: 0, attendees: [], attendees_unnamed: 0 });
  });

  it("a user list Notion will not give falls back to the lookups, and the note still comes back", async () => {
    routedFetch((path) => {
      if (path === "/v1/blocks/meeting_notes/query") return { status: 200, body: { results: [note([USER.id])], has_more: false } };
      if (path === "/v1/users") return { status: 403, body: { object: "error", status: 403, code: "restricted_resource", message: "no" } };
      if (path.startsWith("/v1/users/")) return { status: 200, body: USER };
      return { status: 200, body: empty };
    });
    const out = await call({ include_attendees: true });
    expect(out.results[0]).toMatchObject({ attendees: ["Ada Example"], attendees_unnamed: 0, title: "Sprint planning" });
  });
});

describe("a part the note does not have yet", () => {
  it("a meeting not yet transcribed has a null summary and an empty notes string, as documented", async () => {
    const fresh = structuredClone(QUERY_ANSWER.results[0]);
    fresh.meeting_notes.status = "transcription_not_started";
    fresh.meeting_notes.children = { notes_block_id: NOTES_NEW } as typeof fresh.meeting_notes.children;
    fakeFetch([ok({ results: [fresh], has_more: false }), ok(children())]);
    const out = await call({});
    expect(out.results[0]).toMatchObject({ status: "transcription_not_started", summary: null, notes: "", action_items: [] });
  });
});

/* An answer over the size limit of one answer (response.ts). max_body_chars
 * holds the text of every note, the newest included, so text alone never
 * reaches that limit. What can is the same text as JSON: a control character
 * is written six characters long, and a to-do is written a second time as an
 * action item. Then the newest notes that fit are kept and the answer says
 * the rest were left out. The text is a stub's. */
describe("an answer over the size limit", () => {
  const paragraph = (text: string) => ({
    object: "block",
    id: "cccccccc-0000-4000-8000-000000000001",
    type: "paragraph",
    has_children: false,
    paragraph: { rich_text: [{ type: "text", plain_text: text }] },
  });
  const OVER = "This answer was over the size limit of one answer (900,000 characters)";

  it("keeps the newest notes that fit, and says the oldest were left out and how they are read", async () => {
    const heavy = children(paragraph("\u0001".repeat(100_000)));
    fakeFetch([ok(QUERY_ANSWER), ok(heavy), ok(children()), ok(heavy), ok(children())]);
    const res = await handleMeetingNotes(client(), MEETING_NOTES_TOOL, { max_body_chars: 200_000 });
    expect(res.content[0].text.length).toBeLessThanOrEqual(900_000);
    const out = JSON.parse(res.content[0].text);
    expect(Object.keys(out)).toEqual(["results", "has_more", "next_cursor", "size_cut"]);
    expect(out.results).toHaveLength(1);
    expect(out.results[0]).toMatchObject({ title: "Sprint planning", summary: "\u0001".repeat(100_000) });
    expect(out.has_more).toBe(true);
    expect(out.next_cursor).toBeNull();
    expect(out.size_cut).toEqual({
      results_left_out: 1,
      note: `${OVER}, so the last 1 of 2 results were left out. The notes left out are the oldest of those matched; a narrower date range (since and until) or a title reads them.`,
    });
  });

  const one = { ...QUERY_ANSWER, results: [QUERY_ANSWER.results[0]] };

  it("a newest note far longer than the limit is held to max_body_chars by the notes' own budget, and the size limit is not reached", async () => {
    const giant = children(paragraph("x".repeat(1_000_000)));
    fakeFetch([ok(one), ok(children()), ok(children()), ok(giant)]);
    const res = await handleMeetingNotes(client(), MEETING_NOTES_TOOL, { include_transcript: true });
    expect(res.content[0].text.length).toBeLessThan(200_000);
    const out = JSON.parse(res.content[0].text);
    expect(out).not.toHaveProperty("size_cut");
    expect(out.has_more).toBe(false);
    expect(out.results).toHaveLength(1);
    expect(out.results[0].transcript).toBe("x".repeat(100_000));
    expect(out.results[0].cut.parts).toEqual(["transcript"]);
    expect(out.results[0].cut.reason).toMatch(/held to max_body_chars \(100,000\)/);
  });

  it("a newest note inside max_body_chars that is over the limit as JSON leaves an empty list, and names what makes it smaller", async () => {
    // 160,000 characters of text, inside the budget, and six times that as JSON.
    const heavy = children(paragraph("\u0001".repeat(160_000)));
    fakeFetch([ok(one), ok(children()), ok(children()), ok(heavy)]);
    const withTranscript = await call({ include_transcript: true, max_body_chars: 200_000 });
    expect(withTranscript.results).toEqual([]);
    expect(withTranscript.has_more).toBe(true);
    expect(withTranscript.next_cursor).toBeNull();
    expect(withTranscript.size_cut).toEqual({
      results_left_out: 1,
      note: `${OVER}, so its one result was left out. The newest note alone is over the limit as JSON, though its text is inside max_body_chars (200,000). A smaller max_body_chars holds its text to less. A call without include_transcript leaves its transcript out.`,
    });

    fakeFetch([ok(one), ok(heavy), ok(children())]);
    const without = await call({ max_body_chars: 200_000 });
    expect(without.results).toEqual([]);
    expect(without.size_cut.note).toBe(
      `${OVER}, so its one result was left out. The newest note alone is over the limit as JSON, though its text is inside max_body_chars (200,000). A smaller max_body_chars holds its text to less.`
    );

    // The call the note names: the budget cuts the note's text, and the
    // answer is whole and says the note was cut. The notes part is not asked for.
    const f = fakeFetch([ok(one), ok(heavy)]);
    const smaller = await call({ max_body_chars: 100_000 });
    expect(smaller).not.toHaveProperty("size_cut");
    expect(smaller.results).toHaveLength(1);
    expect(smaller.results[0].summary).toBe("\u0001".repeat(100_000));
    expect(smaller.results[0].cut.parts).toEqual(["summary", "notes"]);
    expect(f.pending()).toBe(0);
  });

  it("at the default max_body_chars, a note of thousands of short to-dos is over the limit as JSON, since each is written again as an action item", async () => {
    const toDo = { object: "block", id: "cccccccc-0000-4000-8000-000000000002", type: "to_do", has_children: false, to_do: { rich_text: [{ type: "text", plain_text: "a" }], checked: false } };
    const toDos = { results: Array.from({ length: 13_000 }, () => toDo), has_more: false, next_cursor: null };
    fakeFetch([ok(one), ok(toDos)]);
    const out = await call({});
    expect(out.results).toEqual([]);
    expect(out.size_cut).toEqual({
      results_left_out: 1,
      note: `${OVER}, so its one result was left out. The newest note alone is over the limit as JSON, though its text is inside max_body_chars (100,000). A smaller max_body_chars holds its text to less.`,
    });

    fakeFetch([ok(one), ok(toDos)]);
    const smaller = await call({ max_body_chars: 50_000 });
    expect(smaller).not.toHaveProperty("size_cut");
    expect(smaller.results[0].action_items).toHaveLength(6_250);
    expect(smaller.results[0].cut.parts).toEqual(["summary", "notes"]);
  });
});

// The ids are used only through the fixture's answers.
void [SUMMARY_NEW, NOTES_NEW, SUMMARY_OLD, NOTES_OLD];
