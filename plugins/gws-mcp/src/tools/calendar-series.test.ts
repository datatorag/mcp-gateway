import { describe, expect, it } from "vitest";
import { payload } from "./fake-client.test-helper.js";
import { handleCalendar } from "./calendar.js";
import { GwsApiError } from "../google-api/errors.js";
import type { GwsClient } from "../gws-client.js";

/* calendar_delete_event with this_and_following (SCRUM-531, PR 2).
 *
 * The Calendar API has no flag for it. Measured live: the series' RRULE is
 * patched to end before the chosen occurrence (COUNT replaced by an UNTIL),
 * and the occurrences from it on are gone; Google answered the patch with
 * "RRULE:FREQ=WEEKLY;UNTIL=20270301T075959Z;BYDAY=MO". So the plugin reads
 * the occurrence, reads its series, checks the rewrite can only shorten it
 * and leaves an occurrence before the cut, and patches the series with the
 * tool's send_updates and If-Match on the etag it read. Anything else is
 * refused before the patch, and the old one-call delete is untouched.
 *
 * Google's answers below are the shapes measured live on a test calendar
 * (a six-week series at 18:00Z), pinned as fixtures:
 *  - events.get on a CANCELLED occurrence id answers 200 with status
 *    "cancelled", recurringEventId, and originalStartTime;
 *  - events.get on an id past the series' end, or on a day the rule does not
 *    hit, answers 404 notFound;
 *  - events.instances with showDeleted false leaves cancelled occurrences
 *    out;
 *  - ending the rule before the 5th kept every exception before the cut (a
 *    renamed 2nd, a cancelled 3rd, a moved 4th), so nothing before the cut
 *    is touched. */

const SERIES = "s3r1esid0abc";
const ETAG = '"3391840000000000"';
const OCCURRENCE = `${SERIES}_20270301T180000Z`;
const CUT = "2027-03-01T18:00:00.000Z";

type Answer = { data: unknown } | { throws: Error };
type Answers = {
  occurrence?: Answer;
  series?: Answer;
  remain?: Answer;
  count?: Answer;
  patch?: Answer;
};

const occurrence = (over: Record<string, unknown> = {}): Answer => ({
  data: { id: OCCURRENCE, status: "confirmed", recurringEventId: SERIES, originalStartTime: { dateTime: "2027-03-01T18:00:00Z" }, ...over },
});
const series = (recurrence: string[], over: Record<string, unknown> = {}): Answer => ({
  data: { id: SERIES, etag: ETAG, recurrence, start: { dateTime: "2027-02-01T18:00:00Z" }, ...over },
});
/** One real occurrence before the cut, as instances answers with showDeleted false. */
const REMAINS: Answer = { data: { items: [{ id: `${SERIES}_20270201T180000Z`, originalStartTime: { dateTime: "2027-02-01T18:00:00Z" } }] } };
const NONE_REMAIN: Answer = { data: { items: [] } };
/** Weekly Mondays at 18:00Z from 2027-01-04, the `from`-th onward, as
 * instances lists them. */
const weekly = (from: number, count: number, status = "confirmed") =>
  Array.from({ length: count }, (_, i) => {
    const iso = new Date(Date.UTC(2027, 0, 4, 18) + (from + i) * 7 * 86_400_000).toISOString().replace(".000", "");
    return { id: `${SERIES}_${iso.replace(/[-:]/g, "")}`, status, originalStartTime: { dateTime: iso } };
  });
const patched = (recurrence: string[]): Answer => ({ data: { id: SERIES, recurrence } });

/** A client that answers each read by what it is, and records every call. */
function stub(answers: Answers) {
  const calls: Array<Record<string, unknown>> = [];
  const client = {
    api: async (service: string, resource: string, method: string, opts: Record<string, unknown> = {}) => {
      calls.push({ service, resource, method, ...opts });
      const params = (opts.params ?? {}) as Record<string, unknown>;
      const key: keyof Answers =
        method === "patch"
          ? "patch"
          : method === "instances"
            ? params.showDeleted
              ? "count"
              : "remain"
            : calls.filter((c) => c.method === "get").length === 1
              ? "occurrence"
              : "series";
      const answer = answers[key];
      if (!answer) throw new Error(`no answer planned for ${key}`);
      if ("throws" in answer) throw answer.throws;
      return { success: true, data: answer.data };
    },
  } as unknown as GwsClient;
  return { client, calls };
}

async function run(args: Record<string, unknown>, answers: Answers) {
  const { client, calls } = stub(answers);
  const result = await handleCalendar(client, "calendar_delete_event", { this_and_following: true, ...args });
  return { calls, answer: payload(result) };
}

async function refused(args: Record<string, unknown>, answers: Answers) {
  const { client, calls } = stub(answers);
  let error: Error & { status?: number; request?: unknown } = new Error("not refused");
  try {
    await handleCalendar(client, "calendar_delete_event", { this_and_following: true, ...args });
  } catch (err) {
    error = err as typeof error;
  }
  return { calls, message: error.message, error };
}

const methods = (calls: Array<Record<string, unknown>>) => calls.map((c) => c.method);

describe("calendar_delete_event this_and_following", () => {
  it("reads the occurrence, the series, and what remains, and patches the RRULE to end one second before the occurrence, under If-Match", async () => {
    const { calls, answer } = await run({ event_id: OCCURRENCE, send_updates: "none" }, {
      occurrence: occurrence(),
      series: series(["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6"]),
      remain: REMAINS,
      count: { data: { items: weekly(1, 4) } },
      patch: patched(["RRULE:FREQ=WEEKLY;UNTIL=20270301T175959Z;BYDAY=MO"]),
    });
    expect(calls).toEqual([
      {
        service: "calendar",
        resource: "events",
        method: "get",
        params: { calendarId: "primary", eventId: OCCURRENCE, fields: "id,status,recurringEventId,originalStartTime,recurrence" },
      },
      {
        service: "calendar",
        resource: "events",
        method: "get",
        params: { calendarId: "primary", eventId: SERIES, fields: "id,etag,recurrence,start" },
      },
      {
        service: "calendar",
        resource: "events",
        method: "instances",
        params: { calendarId: "primary", eventId: SERIES, timeMax: CUT, maxResults: 1, fields: "items(id,originalStartTime)" },
      },
      {
        service: "calendar",
        resource: "events",
        method: "instances",
        params: {
          calendarId: "primary",
          eventId: SERIES,
          timeMax: CUT,
          maxResults: 6,
          showDeleted: true,
          fields: "items(id,status,originalStartTime),nextPageToken",
        },
      },
      {
        service: "calendar",
        resource: "events",
        method: "patch",
        params: { calendarId: "primary", eventId: SERIES, sendUpdates: "none", fields: "id,recurrence" },
        jsonBody: { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270301T175959Z"] },
        ifMatch: ETAG,
      },
    ]);
    expect(answer).toEqual({
      message: "This and following occurrences deleted.",
      series_id: SERIES,
      deleted_from: "2027-03-01T18:00:00Z",
      recurrence: ["RRULE:FREQ=WEEKLY;UNTIL=20270301T175959Z;BYDAY=MO"],
    });
  });

  it("sends send_updates all on the patch when it is left out, on the calendar named", async () => {
    const { calls } = await run({ event_id: OCCURRENCE, calendar_id: "team@example.test" }, {
      occurrence: occurrence(),
      series: series(["RRULE:FREQ=WEEKLY;BYDAY=MO"]),
      remain: REMAINS,
      patch: patched([]),
    });
    expect(calls.at(-1)!.params).toEqual({ calendarId: "team@example.test", eventId: SERIES, sendUpdates: "all", fields: "id,recurrence" });
    expect(calls.every((c) => (c.params as Record<string, unknown>).calendarId === "team@example.test")).toBe(true);
  });

  it.each([
    ["COUNT is replaced in place", "RRULE:FREQ=WEEKLY;COUNT=6;BYDAY=MO", "RRULE:FREQ=WEEKLY;UNTIL=20270301T175959Z;BYDAY=MO", true],
    ["a later UNTIL is replaced", "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20271231T000000Z", "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270301T175959Z", false],
    [
      "an open rule gains an UNTIL, other parts kept",
      "RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,WE;WKST=SU",
      "RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,WE;WKST=SU;UNTIL=20270301T175959Z",
      false,
    ],
  ])("%s, and only a COUNT rule is counted", async (_label, rule, expected, counted) => {
    const { calls } = await run({ event_id: OCCURRENCE, send_updates: "none" }, {
      occurrence: occurrence(),
      series: series([rule]),
      remain: REMAINS,
      count: { data: { items: weekly(1, 4) } },
      patch: patched([]),
    });
    expect((calls.at(-1)!.jsonBody as { recurrence: string[] }).recurrence).toEqual([expected]);
    expect(methods(calls).filter((m) => m === "instances")).toHaveLength(counted ? 2 : 1);
  });

  it("keeps EXDATE and EXRULE lines and an RDATE before the occurrence as they are", async () => {
    const lines = [
      "EXDATE;TZID=America/Los_Angeles:20270215T100000",
      "RRULE:FREQ=WEEKLY;BYDAY=MO",
      "RDATE;TZID=America/Los_Angeles:20270217T100000",
      "RDATE:20270218T180000Z",
      "EXRULE:FREQ=MONTHLY;BYMONTHDAY=1",
    ];
    const { calls } = await run({ event_id: OCCURRENCE, send_updates: "none" }, {
      occurrence: occurrence(),
      series: series(lines, { start: { dateTime: "2027-02-01T10:00:00-08:00", timeZone: "America/Los_Angeles" } }),
      remain: REMAINS,
      patch: patched([]),
    });
    expect((calls.at(-1)!.jsonBody as { recurrence: string[] }).recurrence).toEqual([
      "EXDATE;TZID=America/Los_Angeles:20270215T100000",
      "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270301T175959Z",
      "RDATE;TZID=America/Los_Angeles:20270217T100000",
      "RDATE:20270218T180000Z",
      "EXRULE:FREQ=MONTHLY;BYMONTHDAY=1",
    ]);
  });

  it("an all-day series ends on the day before the occurrence, as a date", async () => {
    const { calls, answer } = await run({ event_id: `${SERIES}_20270301`, send_updates: "none" }, {
      occurrence: occurrence({ id: `${SERIES}_20270301`, originalStartTime: { date: "2027-03-01" } }),
      series: series(["RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270329"], { start: { date: "2027-02-01" } }),
      remain: { data: { items: [{ id: `${SERIES}_20270201`, originalStartTime: { date: "2027-02-01" } }] } },
      patch: patched(["RRULE:FREQ=WEEKLY;UNTIL=20270228;BYDAY=MO"]),
    });
    expect((calls.at(-1)!.jsonBody as { recurrence: string[] }).recurrence).toEqual(["RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270228"]);
    expect((calls[2].params as Record<string, unknown>).timeMax).toBe("2027-03-01T00:00:00.000Z");
    expect(answer.deleted_from).toBe("2027-03-01");
  });

  describe("refused in words, with nothing patched", () => {
    const notPatched = (calls: Array<Record<string, unknown>>) => expect(methods(calls)).not.toContain("patch");

    it("a series id", async () => {
      const { calls, message } = await refused({ event_id: SERIES, send_updates: "none" }, {
        occurrence: { data: { id: SERIES, status: "confirmed", recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] } },
      });
      expect(message).toBe(
        `calendar_delete_event: this_and_following takes one occurrence's ID, and ${SERIES} is the series ID; the series ID without this_and_following deletes every occurrence. Nothing was sent.`
      );
      expect(calls).toHaveLength(1);
    });

    it("an event that does not repeat", async () => {
      const { calls, message } = await refused({ event_id: "plain1", send_updates: "none" }, {
        occurrence: { data: { id: "plain1", status: "confirmed" } },
      });
      expect(message).toBe("calendar_delete_event: this_and_following takes one occurrence of a repeating event, and plain1 does not repeat. Nothing was sent.");
      expect(calls).toHaveLength(1);
    });

    it("a cancelled occurrence (live: 200 with status cancelled), and any status but confirmed", async () => {
      for (const status of ["cancelled", "tentative", undefined]) {
        const { calls, message } = await refused({ event_id: OCCURRENCE, send_updates: "none" }, { occurrence: occurrence({ status }) });
        expect(message).toBe(
          `calendar_delete_event: ${OCCURRENCE} is not a confirmed occurrence (Google reports its status as ${status ?? "absent"}), so the series is not ended before it. Nothing was sent.`
        );
        expect(calls).toHaveLength(1);
      }
    });

    it("an id past the series' end or on a day the rule does not hit (live: 404 notFound), in words naming why, typed", async () => {
      const notFound = new GwsApiError(
        'API error: {"error":{"code":404,"message":"Not Found","reason":"notFound"}}',
        404,
        "notFound",
        { service: "calendar", resource: "events", pathParams: { calendarId: "primary", eventId: `${SERIES}_20270315T180000Z` } }
      );
      const { calls, message, error } = await refused({ event_id: `${SERIES}_20270315T180000Z`, send_updates: "none" }, {
        occurrence: { throws: notFound },
      });
      expect(message).toBe(
        `calendar_delete_event: Google Calendar has no occurrence ${SERIES}_20270315T180000Z; an ID past the series' end, or on a day its rule does not hit, reads this way, so there is nothing to end the series before. Nothing was sent. (Google: 404 notFound)`
      );
      expect(error).toBeInstanceOf(GwsApiError);
      expect(error.status).toBe(404);
      // No request on it, so the CallTool catch does not replace the words.
      expect(error.request).toBeUndefined();
      expect(calls).toHaveLength(1);
    });

    it("a series whose UNTIL already ends before the occurrence, which the rewrite would lengthen", async () => {
      for (const until of ["20270222T180000Z", "20270301T175959Z"]) {
        const { calls, message } = await refused({ event_id: OCCURRENCE, send_updates: "none" }, {
          occurrence: occurrence(),
          series: series([`RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=${until}`]),
        });
        expect(message).toBe(
          `calendar_delete_event: the series already ends before ${OCCURRENCE}, so ending it there would add occurrences, not remove them. Nothing was sent.`
        );
        notPatched(calls);
      }
    });

    it("an all-day series whose date UNTIL already ends before the occurrence", async () => {
      const { calls, message } = await refused({ event_id: `${SERIES}_20270301`, send_updates: "none" }, {
        occurrence: occurrence({ id: `${SERIES}_20270301`, originalStartTime: { date: "2027-03-01" } }),
        series: series(["RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270228"], { start: { date: "2027-02-01" } }),
      });
      expect(message).toMatch(/the series already ends before/);
      notPatched(calls);
    });

    it("a COUNT series whose count is used up before the occurrence, cancelled occurrences and EXDATEs counted", async () => {
      for (const [label, items, extra] of [
        ["six occurrences", weekly(0, 6), []],
        ["four, one of them cancelled, and two excluded dates", [...weekly(0, 3), ...weekly(3, 1, "cancelled")], ["EXDATE:20270101T180000Z,20270108T180000Z"]],
      ] as const) {
        const { calls, message } = await refused({ event_id: OCCURRENCE, send_updates: "none" }, {
          occurrence: occurrence(),
          series: series(["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6", ...extra]),
          remain: REMAINS,
          count: { data: { items } },
        });
        expect(message, label).toBe(
          `calendar_delete_event: the series already ends before ${OCCURRENCE}, so ending it there would add occurrences, not remove them. Nothing was sent.`
        );
        notPatched(calls);
      }
    });

    it("a COUNT too large to count in one read", async () => {
      const { calls, message } = await refused({ event_id: OCCURRENCE, send_updates: "none" }, {
        occurrence: occurrence(),
        series: series(["RRULE:FREQ=DAILY;COUNT=5000"]),
        remain: REMAINS,
        count: { data: { items: weekly(1, 4), nextPageToken: "more" } },
      });
      expect(message).toMatch(/cannot be ended before this occurrence safely, because more than 2,500 of its occurrences fall before it/);
      expect((calls[3].params as Record<string, unknown>).maxResults).toBe(2500);
      notPatched(calls);
    });

    it("no real occurrence before the cut (the first one, a DTSTART the rule does not hit, or earlier ones deleted), asked of Google", async () => {
      for (const [label, remain] of [
        ["none listed", NONE_REMAIN],
        ["only one moved there from after the cut", { data: { items: [{ id: `${SERIES}_20270308T180000Z`, originalStartTime: { dateTime: "2027-03-08T18:00:00Z" } }] } }],
      ] as const) {
        const { calls, message } = await refused({ event_id: OCCURRENCE, send_updates: "none" }, {
          occurrence: occurrence(),
          series: series(["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6"]),
          remain,
        });
        expect(message, label).toBe(
          `calendar_delete_event: no occurrence of the series would remain before ${OCCURRENCE}, so this and following is the whole series; the series ID, ${SERIES}, without this_and_following deletes it. Nothing was sent.`
        );
        expect(methods(calls)).toEqual(["get", "get", "instances"]);
      }
    });

    it("a series whose start cannot be read is refused, not skipped", async () => {
      for (const start of [undefined, { dateTime: "soon" }, {}]) {
        const { calls, message } = await refused({ event_id: OCCURRENCE, send_updates: "none" }, {
          occurrence: occurrence(),
          series: series(["RRULE:FREQ=WEEKLY;BYDAY=MO"], { start }),
        });
        expect(message).toBe(`calendar_delete_event: Google gave no start for the series ${SERIES} that can be read, so it is not changed. Nothing was sent.`);
        expect(calls).toHaveLength(2);
      }
    });

    it("a series with no etag, so a change made meanwhile could not be detected", async () => {
      const { calls, message } = await refused({ event_id: OCCURRENCE, send_updates: "none" }, {
        occurrence: occurrence(),
        series: series(["RRULE:FREQ=WEEKLY;BYDAY=MO"], { etag: undefined }),
      });
      expect(message).toBe(
        `calendar_delete_event: Google gave no version (etag) for the series ${SERIES}, so a change made to it meanwhile could not be detected; it is not changed. Nothing was sent.`
      );
      expect(calls).toHaveLength(2);
    });

    it.each([
      ["two RRULEs", ["RRULE:FREQ=WEEKLY;BYDAY=MO", "RRULE:FREQ=WEEKLY;BYDAY=FR"], "it has 2 RRULE lines"],
      ["no RRULE", ["RDATE:20270201T180000Z,20270308T180000Z"], "it has no RRULE line"],
      ["an RRULE with parameters", ["RRULE;X-NAME=1:FREQ=WEEKLY"], "its RRULE line is not in the form RRULE:<parts>"],
      ["an UNTIL in local time", ["RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20271231T000000"], "its UNTIL cannot be compared with this occurrence"],
      ["an RDATE on the occurrence", ["RRULE:FREQ=WEEKLY;BYDAY=MO", "RDATE:20270301T180000Z"], "an RDATE falls on or after this occurrence"],
      ["an RDATE after it, by date", ["RRULE:FREQ=WEEKLY;BYDAY=MO", "RDATE;VALUE=DATE:20270201,20270401"], "an RDATE falls on or after this occurrence"],
      ["an RDATE period", ["RRULE:FREQ=WEEKLY;BYDAY=MO", "RDATE;VALUE=PERIOD:20270201T180000Z/PT1H"], "an RDATE cannot be read"],
      ["an RDATE in floating time with no zone", ["RRULE:FREQ=WEEKLY;BYDAY=MO", "RDATE:20270210T100000"], "an RDATE cannot be read"],
      ["an EXDATE it cannot read on a COUNT rule", ["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6", "EXDATE;VALUE=PERIOD:x"], "an EXDATE cannot be read"],
    ])("a rule it cannot rewrite safely: %s", async (_label, lines, why) => {
      const { calls, message } = await refused({ event_id: OCCURRENCE, send_updates: "none" }, { occurrence: occurrence(), series: series(lines) });
      expect(message).toBe(
        `calendar_delete_event: the series' repeat rule cannot be ended before this occurrence safely, because ${why}. The series is unchanged; calendar_update_event's recurrence on the series ID, ${SERIES}, sets the rule whole. Nothing was sent.`
      );
      expect(calls).toHaveLength(2);
    });

    it("a series changed after it was read: Google's 412 on the If-Match patch, in words, typed", async () => {
      const stale = new GwsApiError(
        'API error: {"error":{"code":412,"message":"Precondition Failed","reason":"conditionNotMet"}}',
        412,
        "conditionNotMet",
        { service: "calendar", resource: "events", pathParams: { calendarId: "primary", eventId: SERIES } }
      );
      const { calls, message, error } = await refused({ event_id: OCCURRENCE, send_updates: "none" }, {
        occurrence: occurrence(),
        series: series(["RRULE:FREQ=WEEKLY;BYDAY=MO"]),
        remain: REMAINS,
        patch: { throws: stale },
      });
      expect(message).toBe(
        `calendar_delete_event: the series ${SERIES} changed after it was read, so Google refused the change and the series is as it was; no one was emailed. Reading the series again shows its new state. (Google: 412 conditionNotMet)`
      );
      expect(error).toBeInstanceOf(GwsApiError);
      expect(error.status).toBe(412);
      expect(calls.at(-1)!.ifMatch).toBe(ETAG);
    });
  });

  it("any other refusal from Google on the patch comes back as Google's own typed error", async () => {
    const err = new GwsApiError("API error: 403 forbidden", 403, "forbidden");
    const { error } = await refused({ event_id: OCCURRENCE, send_updates: "none" }, {
      occurrence: occurrence(),
      series: series(["RRULE:FREQ=WEEKLY;BYDAY=MO"]),
      remain: REMAINS,
      patch: { throws: err },
    });
    expect(error).toBe(err);
  });

  it("is a boolean on the served schema, and the description says what it reaches", async () => {
    const { calendarTools } = await import("./calendar.js");
    const tool = calendarTools.find((t) => t.name === "calendar_delete_event")!;
    expect(tool.inputSchema.properties.this_and_following).toMatchObject({ type: "boolean" });
    expect(tool.inputSchema.required).toEqual(["event_id"]);
    expect(tool.description).toContain("this_and_following");
  });
});
