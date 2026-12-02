import type { TestCase } from "../types";
import { resultJson, resultText } from "../result-json";

type Note = {
  id?: unknown;
  title?: unknown;
  status?: unknown;
  summary?: unknown;
  action_items?: unknown;
  transcript?: unknown;
  attendee_count?: unknown;
  attendees?: unknown;
};

/** The day the test workspace's first AI meeting note was recorded. A fixed
 * start keeps that note in range however old it gets. */
const SINCE = "2026-11-19";

/** Every optional filter the tool sends at once: an exact and a relative
 * date, a title, and a limit. */
const FULL_QUERY = { since: SINCE, until: "today", title: "meeting", limit: 5 };

/** The plugin's sentence for a workspace whose Notion plan has no API access
 * to AI meeting notes (`NO_MEETING_NOTES_PLAN` in notion-mcp's
 * notion-meetings.ts). The runner cannot import the plugin, so it matches
 * the sentence's fixed words; a change there must change this. */
const PLAN_REFUSAL = /plan does not include API access to AI meeting notes/;

/**
 * NT15 (Notion scenario, SCRUM-501): `notion_list_meeting_notes` reads the
 * workspace's Notion AI meeting notes with their summary and action items,
 * and leaves the transcript and the attendees' names out unless asked.
 *
 * It reads; nothing is created, so there is nothing to clean up. On a
 * workspace whose plan includes AI meeting notes, the recorded note must come
 * back with its summary and action items. On one whose plan does not, as the
 * test workspace's does not today, the right answer is the refusal that names
 * the plan, and the case passes on exactly that sentence; any other refusal
 * fails.
 */
export const nt15NotionMeetingNotes: TestCase = {
  id: "NT15",
  title: "meeting notes come back with their summary and action items, and the transcript only when asked",
  covers: ["notion-mcp__notion_list_meeting_notes"],
  accounts: ["notion"],
  run: async (ctx) => {
    const listed = await ctx.call("notion-mcp__notion_list_meeting_notes", { since: SINCE }, { as: "notion" });
    if (listed.isError) {
      const said = resultText(listed);
      if (PLAN_REFUSAL.test(said)) {
        ctx.evidence("the workspace's plan has no API access to AI meeting notes, and the refusal names the plan");
        // Notion checks a query's body before the plan, so a query with every
        // optional filter still earns the plan refusal only if its body is one
        // Notion accepts (SCRUM-519). Without this, the case could not fail on
        // a malformed query with any of them.
        const full = await ctx.call("notion-mcp__notion_list_meeting_notes", FULL_QUERY, { as: "notion" });
        const fullSaid = resultText(full);
        if (!full.isError || !PLAN_REFUSAL.test(fullSaid)) {
          throw new Error(`with every optional filter, the query was not refused for the plan alone: ${fullSaid.slice(0, 300)}`);
        }
        ctx.evidence("with since, until, title, and limit, the query's body is accepted and only the plan refuses it");
        return;
      }
      throw new Error(`the meeting notes query was refused for a reason other than the plan: ${said.slice(0, 300)}`);
    }
    // Where the plan allows the query, every optional filter at once is still
    // a body Notion takes (SCRUM-519).
    const full = await ctx.call("notion-mcp__notion_list_meeting_notes", FULL_QUERY, { as: "notion" });
    if (full.isError) throw new Error(`with every optional filter, the query was refused: ${resultText(full).slice(0, 300)}`);
    ctx.evidence("with since, until, title, and limit, the query is answered");
    const answer = resultJson<{ results?: unknown; has_more?: unknown; next_cursor?: unknown }>("notion_list_meeting_notes", listed);
    if (!Array.isArray(answer.results)) throw new Error("the answer has no results list");
    if (typeof answer.has_more !== "boolean" || answer.next_cursor !== null) {
      throw new Error("the answer is not {results, has_more, next_cursor: null}");
    }
    const notes = answer.results as Note[];
    ctx.evidence(`${notes.length} meeting note(s) since ${SINCE}, has_more ${answer.has_more}`);
    if (notes.length === 0) throw new Error("no meeting notes came back, though the test workspace holds one");

    for (const n of notes) {
      if (typeof n.id !== "string" || typeof n.title !== "string" || typeof n.status !== "string") {
        throw new Error("a note is missing its id, title, or status");
      }
      if ("transcript" in n) throw new Error("a note carries a transcript that was not asked for");
      if (!Array.isArray(n.action_items)) throw new Error("a note has no action_items list");
      // Names are left out unless asked for; the count is always there.
      if (typeof n.attendee_count !== "number") throw new Error("a note has no attendee_count");
      if ("attendees" in n) throw new Error("a note carries attendee names that were not asked for");
    }
    const ready = notes.filter((n) => n.status === "notes_ready");
    if (!ready.some((n) => typeof n.summary === "string" && n.summary.trim() !== "")) {
      throw new Error("no finished note came back with its summary");
    }
    const withActions = ready.filter((n) => (n.action_items as unknown[]).length > 0);
    ctx.evidence(`${ready.length} finished note(s), ${withActions.length} with action items`);
    if (withActions.length === 0) throw new Error("no finished note came back with an action item, though the fixture note has two");

    const asked = await ctx.call(
      "notion-mcp__notion_list_meeting_notes",
      { since: SINCE, limit: 1, include_transcript: true },
      { as: "notion" }
    );
    const one = resultJson<{ results?: Note[] }>("notion_list_meeting_notes", asked).results ?? [];
    if (one.length !== 1 || !("transcript" in one[0])) {
      throw new Error("with include_transcript, the note does not carry a transcript field");
    }
    ctx.evidence(`with include_transcript, the transcript is ${typeof one[0].transcript}`);
  },
};
