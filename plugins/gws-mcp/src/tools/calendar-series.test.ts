import { describe, expect, it } from "vitest";
import { fakeClient, payload } from "./fake-client.test-helper.js";
import { handleCalendar } from "./calendar.js";
import { GwsApiError } from "../google-api/errors.js";
import type { GwsClient } from "../gws-client.js";

/* calendar_delete_event with this_and_following (SCRUM-531, PR 2).
 *
 * The Calendar API has no flag for it. Measured live: the series' RRULE is
 * patched to end before the chosen occurrence (COUNT replaced by an UNTIL),
 * and the occurrences from it on are gone; Google answered the patch with
 * "RRULE:FREQ=WEEKLY;UNTIL=20270301T075959Z;BYDAY=MO". So the plugin reads
 * the occurrence, reads its series, rewrites the one RRULE to an UNTIL one
 * second before the occurrence's original start, and patches the series
 * with the tool's send_updates. Anything it cannot rewrite safely is refused
 * before the patch, and the old one-call delete is untouched. */

const SERIES = "s3r1esid0abc";
const OCCURRENCE = `${SERIES}_20270301T180000Z`;
const ZONE = "America/Los_Angeles";

const occurrence = (over: Record<string, unknown> = {}) => ({
  data: {
    id: OCCURRENCE,
    status: "confirmed",
    recurringEventId: SERIES,
    originalStartTime: { dateTime: "2027-03-01T10:00:00-08:00", timeZone: ZONE },
    ...over,
  },
});
const series = (recurrence: string[], start: Record<string, unknown> = { dateTime: "2027-02-01T10:00:00-08:00", timeZone: ZONE }) => ({
  data: { id: SERIES, recurrence, start },
});
const patched = (recurrence: string[]) => ({ data: { id: SERIES, recurrence } });

async function run(args: Record<string, unknown>, plan: Array<{ data?: unknown }>) {
  const { client, calls } = fakeClient(plan);
  const result = await handleCalendar(client, "calendar_delete_event", { this_and_following: true, ...args });
  return { calls, answer: payload(result) };
}

async function refused(args: Record<string, unknown>, plan: Array<{ data?: unknown }>) {
  const { client, calls } = fakeClient(plan);
  let message = "";
  try {
    await handleCalendar(client, "calendar_delete_event", { this_and_following: true, ...args });
  } catch (err) {
    message = (err as Error).message;
  }
  return { calls, message };
}

describe("calendar_delete_event this_and_following", () => {
  it("reads the occurrence and its series, and patches the series' RRULE to end one second before the occurrence", async () => {
    const { calls, answer } = await run({ event_id: OCCURRENCE, send_updates: "none" }, [
      occurrence(),
      series(["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6"]),
      patched(["RRULE:FREQ=WEEKLY;UNTIL=20270301T175959Z;BYDAY=MO"]),
    ]);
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
        params: { calendarId: "primary", eventId: SERIES, fields: "id,recurrence,start" },
      },
      {
        service: "calendar",
        resource: "events",
        method: "patch",
        params: { calendarId: "primary", eventId: SERIES, sendUpdates: "none", fields: "id,recurrence" },
        jsonBody: { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270301T175959Z"] },
      },
    ]);
    expect(answer).toEqual({
      message: "This and following occurrences deleted.",
      series_id: SERIES,
      deleted_from: "2027-03-01T10:00:00-08:00",
      recurrence: ["RRULE:FREQ=WEEKLY;UNTIL=20270301T175959Z;BYDAY=MO"],
    });
  });

  it("sends send_updates all on the patch when it is left out, on the calendar named", async () => {
    const { calls } = await run({ event_id: OCCURRENCE, calendar_id: "team@example.test" }, [
      occurrence(),
      series(["RRULE:FREQ=WEEKLY;BYDAY=MO"]),
      patched([]),
    ]);
    expect(calls[2].params).toEqual({ calendarId: "team@example.test", eventId: SERIES, sendUpdates: "all", fields: "id,recurrence" });
    expect(calls.every((c) => (c.params as Record<string, unknown>).calendarId === "team@example.test")).toBe(true);
  });

  it.each([
    ["COUNT is replaced in place", "RRULE:FREQ=WEEKLY;COUNT=6;BYDAY=MO", "RRULE:FREQ=WEEKLY;UNTIL=20270301T175959Z;BYDAY=MO"],
    ["a later UNTIL is replaced", "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20271231T000000Z", "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270301T175959Z"],
    ["an open rule gains an UNTIL, other parts kept", "RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,WE;WKST=SU", "RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,WE;WKST=SU;UNTIL=20270301T175959Z"],
  ])("%s", async (_label, rule, expected) => {
    const { calls } = await run({ event_id: OCCURRENCE, send_updates: "none" }, [occurrence(), series([rule]), patched([])]);
    expect((calls[2].jsonBody as { recurrence: string[] }).recurrence).toEqual([expected]);
  });

  it("keeps EXDATE and EXRULE lines and an RDATE before the occurrence as they are", async () => {
    const lines = [
      "EXDATE;TZID=America/Los_Angeles:20270215T100000",
      "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6",
      "RDATE;TZID=America/Los_Angeles:20270217T100000",
      "RDATE:20270218T180000Z",
      "EXRULE:FREQ=MONTHLY;BYMONTHDAY=1",
    ];
    const { calls } = await run({ event_id: OCCURRENCE, send_updates: "none" }, [occurrence(), series(lines), patched([])]);
    expect((calls[2].jsonBody as { recurrence: string[] }).recurrence).toEqual([
      "EXDATE;TZID=America/Los_Angeles:20270215T100000",
      "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270301T175959Z",
      "RDATE;TZID=America/Los_Angeles:20270217T100000",
      "RDATE:20270218T180000Z",
      "EXRULE:FREQ=MONTHLY;BYMONTHDAY=1",
    ]);
  });

  it("an all-day series ends on the day before the occurrence, as a date", async () => {
    const { calls, answer } = await run({ event_id: `${SERIES}_20270301`, send_updates: "none" }, [
      occurrence({ id: `${SERIES}_20270301`, originalStartTime: { date: "2027-03-01" } }),
      series(["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6"], { date: "2027-02-01" }),
      patched(["RRULE:FREQ=WEEKLY;UNTIL=20270228;BYDAY=MO"]),
    ]);
    expect((calls[2].jsonBody as { recurrence: string[] }).recurrence).toEqual(["RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270228"]);
    expect(answer.deleted_from).toBe("2027-03-01");
  });

  describe("refused in words, with nothing patched", () => {
    it("a series id", async () => {
      const { calls, message } = await refused({ event_id: SERIES, send_updates: "none" }, [
        { data: { id: SERIES, status: "confirmed", recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] } },
      ]);
      expect(message).toBe(
        `calendar_delete_event: this_and_following takes one occurrence's ID, and ${SERIES} is the series ID; the series ID without this_and_following deletes every occurrence. Nothing was sent.`
      );
      expect(calls).toHaveLength(1);
    });

    it("an event that does not repeat", async () => {
      const { calls, message } = await refused({ event_id: "plain1", send_updates: "none" }, [
        { data: { id: "plain1", status: "confirmed" } },
      ]);
      expect(message).toBe("calendar_delete_event: this_and_following takes one occurrence of a repeating event, and plain1 does not repeat. Nothing was sent.");
      expect(calls).toHaveLength(1);
    });

    it("the first occurrence, which would leave a series with none", async () => {
      const first = `${SERIES}_20270201T180000Z`;
      const { calls, message } = await refused({ event_id: first, send_updates: "none" }, [
        occurrence({ id: first, originalStartTime: { dateTime: "2027-02-01T10:00:00-08:00", timeZone: ZONE } }),
        series(["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6"]),
      ]);
      expect(message).toBe(
        `calendar_delete_event: ${first} is the series' first occurrence, so this and following is the whole series; the series ID, ${SERIES}, without this_and_following deletes it. Nothing was sent.`
      );
      expect(calls).toHaveLength(2);
    });

    it.each([
      ["two RRULEs", ["RRULE:FREQ=WEEKLY;BYDAY=MO", "RRULE:FREQ=WEEKLY;BYDAY=FR"], "it has 2 RRULE lines"],
      ["no RRULE", ["RDATE:20270201T180000Z,20270308T180000Z"], "it has no RRULE line"],
      ["an RRULE with parameters", ["RRULE;X-NAME=1:FREQ=WEEKLY"], "its RRULE line is not in the form RRULE:<parts>"],
      ["an RDATE on the occurrence", ["RRULE:FREQ=WEEKLY;BYDAY=MO", "RDATE:20270301T180000Z"], "an RDATE falls on or after this occurrence"],
      ["an RDATE after it, in the series' zone", ["RRULE:FREQ=WEEKLY;BYDAY=MO", "RDATE:20270310T100000"], "an RDATE falls on or after this occurrence"],
      ["an RDATE after it, by date", ["RRULE:FREQ=WEEKLY;BYDAY=MO", "RDATE;VALUE=DATE:20270201,20270401"], "an RDATE falls on or after this occurrence"],
      ["an RDATE period", ["RRULE:FREQ=WEEKLY;BYDAY=MO", "RDATE;VALUE=PERIOD:20270201T180000Z/PT1H"], "an RDATE cannot be read"],
    ])("a rule it cannot rewrite safely: %s", async (_label, lines, why) => {
      const { calls, message } = await refused({ event_id: OCCURRENCE, send_updates: "none" }, [occurrence(), series(lines)]);
      expect(message).toBe(
        `calendar_delete_event: the series' repeat rule cannot be ended before this occurrence safely, because ${why}. The series is unchanged; calendar_update_event's recurrence on the series ID, ${SERIES}, sets the rule whole. Nothing was sent.`
      );
      expect(calls).toHaveLength(2);
    });
  });

  it("a refusal from Google on the patch comes back as Google's typed error", async () => {
    const err = new GwsApiError("API error: 403 forbidden", 403, "forbidden");
    const answers = [occurrence(), series(["RRULE:FREQ=WEEKLY;BYDAY=MO"])];
    const client = {
      api: async () => {
        const next = answers.shift();
        if (!next) throw err;
        return { success: true, data: next.data };
      },
    } as unknown as GwsClient;
    await expect(
      handleCalendar(client, "calendar_delete_event", { event_id: OCCURRENCE, this_and_following: true, send_updates: "none" })
    ).rejects.toBe(err);
  });

  it("is a boolean on the served schema, and the description says what it reaches", async () => {
    const { calendarTools } = await import("./calendar.js");
    const tool = calendarTools.find((t) => t.name === "calendar_delete_event")!;
    expect(tool.inputSchema.properties.this_and_following).toMatchObject({ type: "boolean" });
    expect(tool.inputSchema.required).toEqual(["event_id"]);
    expect(tool.description).toContain("this_and_following");
  });
});
