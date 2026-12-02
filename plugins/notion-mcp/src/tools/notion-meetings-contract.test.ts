import { describe, expect, it } from "vitest";
import { meetingQuery } from "./notion-meetings.js";

/* SCRUM-519: the request body the meeting notes query sends, checked against
 * Notion's reference for `POST /v1/blocks/meeting_notes/query` (Query meeting
 * notes, versions 2026-03-11 and 2026-12-01), for every combination of the
 * tool's optional inputs.
 *
 * The test workspace's plan has no AI meeting notes, so a live call there is
 * refused for the plan and a query is judged only by Notion's first check.
 * This holds the whole body to the reference instead, so a shape the
 * reference does not allow fails here, before any workspace sees it.
 *
 * The rules below are the reference's, written by hand. A rule changed here
 * is a claim about Notion's API: it needs the reference beside it. */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const PROPERTIES = ["title", "attendees", "created_time", "created_by", "last_edited_time", "last_edited_by"];
const DATE_PROPERTIES = ["created_time", "last_edited_time"];
const DATE_OPERATORS = ["date_is", "date_is_before", "date_is_after", "date_is_on_or_before", "date_is_on_or_after"];
const TEXT_OPERATORS = ["string_is", "string_is_not", "string_contains", "string_does_not_contain", "string_starts_with", "string_ends_with"];
const RELATIVE_DATES = ["today", "tomorrow", "yesterday", "one_week_ago", "one_week_from_now", "one_month_ago", "one_month_from_now"];

/** Every way the body breaks the reference, as sentences; empty when it holds. */
function violations(body: Obj): string[] {
  const out: string[] = [];
  const keys = Object.keys(body).filter((k) => !["filter", "sort", "limit"].includes(k));
  if (keys.length) out.push(`unknown top-level keys: ${keys.join(", ")}`);

  const filter = body.filter;
  if (filter !== undefined) {
    if (!isObj(filter)) out.push("filter is not an object");
    else {
      // The top level is a combinator: a lone property filter there was
      // refused live ("body.filter.operator should be defined", 2026-11-20).
      if (!["and", "or"].includes(filter.operator as string)) out.push("filter.operator is not and/or");
      if (!Array.isArray(filter.filters) || filter.filters.length === 0) out.push("filter.filters is empty or missing");
      else if (filter.filters.length > 100) out.push("more than 100 filters");
      for (const c of Array.isArray(filter.filters) ? filter.filters : []) out.push(...conditionViolations(c));
    }
  }

  if (body.sort !== undefined) {
    if (!Array.isArray(body.sort) || body.sort.length > 100) out.push("sort is not an array of at most 100");
    for (const s of Array.isArray(body.sort) ? body.sort : []) {
      if (!isObj(s) || !PROPERTIES.includes(s.property as string)) out.push(`sort property ${JSON.stringify(isObj(s) ? s.property : s)} is not one of the reference's`);
      else if (!["ascending", "descending"].includes(s.direction as string)) out.push("sort direction is not ascending/descending");
    }
  }

  if (body.limit !== undefined && !(Number.isInteger(body.limit) && (body.limit as number) >= 1 && (body.limit as number) <= 50)) {
    out.push(`limit ${String(body.limit)} is not an integer from 1 to 50`);
  }
  return out;
}

function conditionViolations(c: unknown): string[] {
  if (!isObj(c)) return ["a condition is not an object"];
  const property = c.property as string;
  if (!PROPERTIES.includes(property)) return [`property ${JSON.stringify(property)} is not one of the reference's`];
  const f = c.filter;
  if (!isObj(f)) return [`${property}: filter is missing`];
  const op = f.operator as string;
  const v = f.value;
  if (DATE_PROPERTIES.includes(property)) {
    if (!DATE_OPERATORS.includes(op)) return [`${property}: ${op} is not a date operator`];
    if (!isObj(v)) return [`${property}: value is missing`];
    if (v.type === "relative") return RELATIVE_DATES.includes(v.value as string) ? [] : [`${property}: relative ${String(v.value)} is not one of the reference's`];
    if (v.type === "exact" && isObj(v.value) && v.value.type === "date") {
      const ok = typeof v.value.start_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.value.start_date) && Object.keys(v.value).every((k) => ["type", "start_date"].includes(k));
      return ok ? [] : [`${property}: exact date is not {type: date, start_date: YYYY-MM-DD}`];
    }
    return [`${property}: value is neither a relative date nor an exact date`];
  }
  if (property === "title") {
    if (!TEXT_OPERATORS.includes(op)) return [`title: ${op} is not a text operator`];
    if (!isObj(v) || v.type !== "exact" || typeof v.value !== "string" || v.value === "") return ["title: value is not {type: exact, value: <text>}"];
    // Notion's request limits: one rich text content is at most 2,000 characters.
    if ((v.value as string).length > 2000) return ["title: value is longer than 2,000 characters"];
    return [];
  }
  return [`${property}: the tool does not filter on this property, so the check has no rule for it`];
}

/** Every combination of the tool's optional inputs, in the forms its schema takes. */
function* argumentCombinations(): Generator<Obj> {
  const sinces = [undefined, "today", "one_week_ago", "2026-11-01"]; // undefined is "yesterday"
  const untils = [undefined, "today", "2026-11-30"];
  const titles = [undefined, "planning", "  weekly sync  ", "x".repeat(2000)];
  const limits = [undefined, 1, 50, 0, 99, 7.5, "10"];
  for (const since of sinces)
    for (const until of untils)
      for (const title of titles)
        for (const limit of limits) {
          const args: Obj = {};
          if (since !== undefined) args.since = since;
          if (until !== undefined) args.until = until;
          if (title !== undefined) args.title = title;
          if (limit !== undefined) args.limit = limit;
          yield args;
        }
}

describe("the meeting notes query against Notion's reference", () => {
  it("the check refuses the shapes Notion refused or the reference forbids (a control)", () => {
    // Without this, a checker that passes everything would pass below too.
    const lone = { filter: { property: "created_time", filter: { operator: "date_is_on_or_after", value: { type: "relative", value: "yesterday" } } } };
    expect(violations(lone)).not.toEqual([]);
    expect(violations({ limit: 51 })).not.toEqual([]);
    expect(violations({ sort: [{ property: "meeting_start", direction: "descending" }] })).not.toEqual([]);
    expect(violations({ filter: { operator: "and", filters: [{ property: "title", filter: { operator: "date_is", value: { type: "relative", value: "today" } } }] } })).not.toEqual([]);
    expect(violations({ filter: { operator: "and", filters: [{ property: "created_time", filter: { operator: "date_is_on_or_after", value: { type: "relative", value: "last_week" } } }] } })).not.toEqual([]);
    expect(violations({ filter: { operator: "and", filters: [{ property: "title", filter: { operator: "string_contains", value: { type: "exact", value: "x".repeat(2001) } } }] } })).not.toEqual([]);
    expect(violations({})).toEqual([]);
  });

  it("every combination of the tool's inputs sends a body the reference allows", () => {
    const bad: string[] = [];
    for (const args of argumentCombinations()) {
      const v = violations(meetingQuery(args));
      if (v.length) bad.push(`${JSON.stringify(args)}: ${v.join("; ")}`);
    }
    expect(bad).toEqual([]);
  });
});
