import { describe, expect, it } from "vitest";
import { fakeClient, payload } from "./fake-client.test-helper.js";
import { handleCalendar } from "./calendar.js";
import { GwsApiError } from "../google-api/errors.js";

/* SCRUM-531: what an agent can say about an event when it makes or changes
 * one. Each test drives the handler through a fake client and reads the
 * request it sent, in the Calendar API's own shapes (the design note's live
 * results quote them). A check that refuses sends nothing. */

type Step = { data?: unknown; throws?: string };

async function run(tool: string, args: Record<string, unknown>, plan: Step[] = [{ data: { id: "evt1" } }]) {
  const { client, calls } = fakeClient(plan);
  const result = await handleCalendar(client, tool, args);
  return { calls, result };
}

async function refused(tool: string, args: Record<string, unknown>, plan: Step[] = []) {
  const { client, calls } = fakeClient(plan);
  const error = await handleCalendar(client, tool, args).then(
    () => null,
    (e: unknown) => e as Error
  );
  return { error, calls };
}

/** A client whose calls answer in order, where an entry may be an error to throw. */
function scriptedClient(steps: Array<unknown | Error>) {
  const calls: Array<Record<string, unknown>> = [];
  const client = {
    api: async (service: string, resource: string, method: string, opts: Record<string, unknown>) => {
      calls.push({ service, resource, method, ...opts });
      const next = steps.shift();
      if (next instanceof Error) throw next;
      return { success: true, data: next };
    },
  };
  return { client: client as never, calls };
}

const create = (args: Record<string, unknown>, plan?: Step[]) => run("calendar_create_event", args, plan);
const update = (args: Record<string, unknown>, plan?: Step[]) => run("calendar_update_event", args, plan);

describe("all-day events are said by the value (SCRUM-531)", () => {
  it("worked example 4.1: dates make an all-day event, availability free is transparency", async () => {
    const { calls } = await create({
      summary: "Offsite",
      start: "2027-02-01",
      end: "2027-02-03",
      availability: "free",
      send_updates: "none",
    });
    expect(calls).toEqual([
      {
        service: "calendar",
        resource: "events",
        method: "insert",
        params: { calendarId: "primary", sendUpdates: "none" },
        jsonBody: {
          summary: "Offsite",
          start: { date: "2027-02-01" },
          end: { date: "2027-02-03" },
          transparency: "transparent",
        },
      },
    ]);
  });

  it("a date start with a time end is refused before anything is sent", async () => {
    const { error, calls } = await refused("calendar_create_event", {
      summary: "x",
      start: "2027-02-01",
      end: "2027-02-01T10:00:00Z",
    });
    expect(error?.message).toBe(
      "calendar_create_event: start and end must both be dates (all-day) or both be times. Nothing was sent."
    );
    expect(calls).toHaveLength(0);
  });

  it("an all-day end on or before its start is refused, naming the day-after rule", async () => {
    const { error, calls } = await refused("calendar_create_event", { summary: "x", start: "2027-02-01", end: "2027-02-01" });
    expect(error?.message).toBe(
      "calendar_create_event: end is the day after the last day, so a one-day event on 2027-02-01 ends 2027-02-02. Nothing was sent."
    );
    expect(calls).toHaveLength(0);
  });

  it("on update, a date start and end clear the stored time, and a time clears the stored date", async () => {
    const toAllDay = await update({ event_id: "e", start: "2027-02-01", end: "2027-02-02", send_updates: "none" });
    expect(toAllDay.calls[0].jsonBody).toEqual({
      start: { date: "2027-02-01", dateTime: null, timeZone: null },
      end: { date: "2027-02-02", dateTime: null, timeZone: null },
    });
    const toTimed = await update({
      event_id: "e",
      start: "2027-02-01T10:00:00",
      end: "2027-02-01T11:00:00",
      time_zone: "America/Los_Angeles",
      send_updates: "none",
    });
    expect(toTimed.calls[0].jsonBody).toEqual({
      start: { dateTime: "2027-02-01T10:00:00", timeZone: "America/Los_Angeles", date: null },
      end: { dateTime: "2027-02-01T11:00:00", timeZone: "America/Los_Angeles", date: null },
    });
  });
});

describe("time_zone (SCRUM-531)", () => {
  it("rides on a timed start and end, and is left off an all-day one", async () => {
    const timed = await create({ summary: "x", start: "2027-02-01T10:00:00", end: "2027-02-01T11:00:00", time_zone: "Europe/London" });
    expect(timed.calls[0].jsonBody).toMatchObject({
      start: { dateTime: "2027-02-01T10:00:00", timeZone: "Europe/London" },
      end: { dateTime: "2027-02-01T11:00:00", timeZone: "Europe/London" },
    });
    const allDay = await create({ summary: "x", start: "2027-02-01", end: "2027-02-02", time_zone: "Europe/London" });
    expect(allDay.calls[0].jsonBody).toMatchObject({ start: { date: "2027-02-01" }, end: { date: "2027-02-02" } });
  });

  it("a name that is not an IANA zone is refused in words, before the request", async () => {
    const { error, calls } = await refused("calendar_create_event", {
      summary: "x",
      start: "2027-02-01T10:00:00",
      end: "2027-02-01T11:00:00",
      time_zone: "Mars/Olympus",
    });
    expect(error?.message).toBe(
      'calendar_create_event: "Mars/Olympus" is not an IANA time zone, such as America/Los_Angeles. Nothing was sent.'
    );
    expect(calls).toHaveLength(0);
  });

  it("on update, time_zone without start or end is refused, since it is the zone they are read in", async () => {
    const { error, calls } = await refused("calendar_update_event", { event_id: "e", time_zone: "Europe/London" });
    expect(error?.message).toBe(
      "calendar_update_event: time_zone is the zone start and end are read in, so it goes with start or end. Nothing was sent."
    );
    expect(calls).toHaveLength(0);
  });

  it("calendar_list_events sends time_zone as timeZone, and refuses a zone that is not one", async () => {
    const listed = await run("calendar_list_events", { time_zone: "Asia/Tokyo" }, [{ data: { items: [] } }]);
    expect((listed.calls[0].params as Record<string, unknown>).timeZone).toBe("Asia/Tokyo");
    const none = await run("calendar_list_events", {}, [{ data: { items: [] } }]);
    expect(none.calls[0].params).not.toHaveProperty("timeZone");
    const { error, calls } = await refused("calendar_list_events", { time_zone: "Tokyo" });
    expect(error?.message).toBe('calendar_list_events: "Tokyo" is not an IANA time zone, such as America/Los_Angeles. Nothing was sent.');
    expect(calls).toHaveLength(0);
  });
});

describe("recurrence (SCRUM-531)", () => {
  it("worked example 4.2: a weekly meeting with a reminder and a new Meet link", async () => {
    const { calls } = await create({
      summary: "Team sync",
      start: "2027-02-01T10:00:00",
      end: "2027-02-01T10:30:00",
      time_zone: "America/Los_Angeles",
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
      attendees: "a@example.com, b@example.com",
      reminders: [{ method: "popup", minutes: 10 }],
      add_meet: true,
    });
    expect(calls).toHaveLength(1);
    const { params, jsonBody } = calls[0] as { params: unknown; jsonBody: Record<string, unknown> };
    expect(params).toEqual({ calendarId: "primary", sendUpdates: "all", conferenceDataVersion: 1 });
    expect(jsonBody).toMatchObject({
      summary: "Team sync",
      start: { dateTime: "2027-02-01T10:00:00", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2027-02-01T10:30:00", timeZone: "America/Los_Angeles" },
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
      attendees: [{ email: "a@example.com" }, { email: "b@example.com" }],
      reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 10 }] },
      conferenceData: { createRequest: { conferenceSolutionKey: { type: "hangoutsMeet" } } },
    });
  });

  it("a repeating timed event with no time_zone is refused in words, before the request", async () => {
    const { error, calls } = await refused("calendar_create_event", {
      summary: "x",
      start: "2027-02-01T10:00:00-08:00",
      end: "2027-02-01T10:30:00-08:00",
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
    });
    expect(error?.message).toBe(
      "calendar_create_event: a repeating timed event needs time_zone, such as America/Los_Angeles, so its occurrences keep their local time across daylight saving changes. Nothing was sent."
    );
    expect(calls).toHaveLength(0);
  });

  it("a repeating all-day event needs no time zone", async () => {
    const { calls } = await create({ summary: "x", start: "2027-02-01", end: "2027-02-02", recurrence: ["RRULE:FREQ=YEARLY"] });
    expect(calls[0].jsonBody).toMatchObject({ recurrence: ["RRULE:FREQ=YEARLY"] });
  });

  it("a line that is not RRULE, EXRULE, RDATE or EXDATE is refused before the request", async () => {
    const { error, calls } = await refused("calendar_create_event", {
      summary: "x",
      start: "2027-02-01",
      end: "2027-02-02",
      recurrence: ["FREQ=WEEKLY"],
    });
    expect(error?.message).toBe(
      'calendar_create_event: recurrence takes RFC 5545 lines that start RRULE:, EXRULE:, RDATE:, or EXDATE:, such as RRULE:FREQ=WEEKLY;BYDAY=MO; "FREQ=WEEKLY" is not one. Nothing was sent.'
    );
    expect(calls).toHaveLength(0);
  });

  it("Google's 400 invalid on a request carrying recurrence is answered naming the rule, still typed", async () => {
    const google = new GwsApiError('API error: {"error":{"code":400,"message":"Invalid recurrence rule.","reason":"invalid"}}', 400, "invalid", {
      service: "calendar",
      resource: "events",
      pathParams: { calendarId: "primary" },
    });
    const { client } = scriptedClient([google]);
    const error = (await handleCalendar(client, "calendar_create_event", {
      summary: "x",
      start: "2027-02-01",
      end: "2027-02-02",
      recurrence: ["RRULE:FREQ=FORTNIGHTLY"],
    }).catch((e: unknown) => e)) as GwsApiError;
    expect(error).toBeInstanceOf(GwsApiError);
    expect(error.status).toBe(400);
    expect(error.reason).toBe("invalid");
    expect(error.message).toBe(
      'calendar_create_event: Google refused the repeat rule "RRULE:FREQ=FORTNIGHTLY" as invalid; it takes RFC 5545 lines such as RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO. (Google: 400 invalid)'
    );
  });

  it("on update, recurrence on one occurrence's id is refused, naming the series id", async () => {
    const { error, calls } = await refused(
      "calendar_update_event",
      { event_id: "series_20270208T180000Z", recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU"] },
      [{ data: { recurringEventId: "series", start: { dateTime: "2027-02-08T10:00:00-08:00", timeZone: "America/Los_Angeles" } } }]
    );
    expect(error?.message).toBe(
      "calendar_update_event: recurrence can be changed on the series ID, series, not on one occurrence. Nothing was sent."
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "get", params: { eventId: "series_20270208T180000Z", fields: "recurringEventId,start" } });
  });

  it("on update, a series that already has a time zone needs none, and an empty list stops the repeat", async () => {
    const stored = { start: { dateTime: "2027-02-01T10:00:00-08:00", timeZone: "America/Los_Angeles" } };
    const changed = await update({ event_id: "series", recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU"], send_updates: "none" }, [
      { data: stored },
      { data: { id: "series" } },
    ]);
    expect(changed.calls[1]).toMatchObject({ method: "patch", jsonBody: { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU"] } });
    const stopped = await update({ event_id: "series", recurrence: [], send_updates: "none" }, [{ data: stored }, { data: { id: "series" } }]);
    expect(stopped.calls[1]).toMatchObject({ method: "patch", jsonBody: { recurrence: [] } });
  });

  it("on update, making a timed event with no stored time zone repeat needs time_zone", async () => {
    const { error, calls } = await refused("calendar_update_event", { event_id: "e", recurrence: ["RRULE:FREQ=DAILY"] }, [
      { data: { start: { dateTime: "2027-02-01T10:00:00Z" } } },
    ]);
    expect(error?.message).toMatch(/a repeating timed event needs time_zone/);
    expect(calls).toHaveLength(1);
  });
});

describe("guests: optional guests, rooms, and the add and remove arguments (SCRUM-531)", () => {
  it("create takes optional guests and rooms in Google's attendee shape", async () => {
    const { calls } = await create({
      summary: "x",
      start: "2027-02-01T10:00:00Z",
      end: "2027-02-01T11:00:00Z",
      attendees: "a@example.test",
      optional_attendees: "b@example.test, c@example.test",
      rooms: "room-1@resource.example.test",
    });
    expect((calls[0].jsonBody as Record<string, unknown>).attendees).toEqual([
      { email: "a@example.test" },
      { email: "b@example.test", optional: true },
      { email: "c@example.test", optional: true },
      { email: "room-1@resource.example.test", resource: true },
    ]);
  });

  it.each([
    ["an empty entry", "a@example.test, ,b@example.test", "optional_attendees has an empty entry"],
    ["a display name", "Jane <j@example.test>", '"Jane <j@example.test>" is not a plain email address'],
    ["no address at all", "jane", '"jane" is not a plain email address'],
  ])("a new attendee field with %s is refused, naming the field", async (_label, value, words) => {
    const { error, calls } = await refused("calendar_create_event", {
      summary: "x",
      start: "2027-02-01T10:00:00Z",
      end: "2027-02-01T11:00:00Z",
      optional_attendees: value,
    });
    expect(error?.message).toContain(`calendar_create_event: `);
    expect(error?.message).toContain(words);
    expect(error?.message).toContain("Nothing was sent.");
    expect(calls).toHaveLength(0);
  });

  it("worked example 4.3: add_attendees reads the list and patches it back with one more", async () => {
    const read = {
      attendees: [
        { email: "a@example.com", responseStatus: "accepted" },
        { email: "b@example.com", optional: true, responseStatus: "tentative" },
      ],
    };
    const { calls, result } = await update({ event_id: "abc123", add_attendees: "c@example.com" }, [{ data: read }, { data: { id: "abc123" } }]);
    expect(calls).toEqual([
      {
        service: "calendar",
        resource: "events",
        method: "get",
        params: { calendarId: "primary", eventId: "abc123", fields: "attendees,attendeesOmitted,organizer" },
      },
      {
        service: "calendar",
        resource: "events",
        method: "patch",
        params: { calendarId: "primary", eventId: "abc123", sendUpdates: "all" },
        jsonBody: {
          attendees: [
            { email: "a@example.com", responseStatus: "accepted" },
            { email: "b@example.com", optional: true, responseStatus: "tentative" },
            { email: "c@example.com" },
          ],
        },
      },
    ]);
    expect(payload(result)).toEqual({ id: "abc123" });
  });

  it("an address already there keeps its response; add_attendees makes it required, add_optional_attendees optional", async () => {
    const read = { attendees: [{ email: "b@example.com", optional: true, responseStatus: "tentative", comment: "maybe" }] };
    const required = await update({ event_id: "e", add_attendees: "B@example.com" }, [{ data: read }, { data: {} }]);
    expect((required.calls[1].jsonBody as { attendees: unknown }).attendees).toEqual([
      { email: "b@example.com", responseStatus: "tentative", comment: "maybe" },
    ]);
    const read2 = { attendees: [{ email: "a@example.com", responseStatus: "accepted" }] };
    const optional = await update({ event_id: "e", add_optional_attendees: "a@example.com, d@example.com" }, [{ data: read2 }, { data: {} }]);
    expect((optional.calls[1].jsonBody as { attendees: unknown }).attendees).toEqual([
      { email: "a@example.com", responseStatus: "accepted", optional: true },
      { email: "d@example.com", optional: true },
    ]);
  });

  it("add_rooms adds a resource; a room already there is left as it is", async () => {
    const read = { attendees: [{ email: "r1@resource.example.test", resource: true, responseStatus: "accepted" }] };
    const { calls } = await update({ event_id: "e", add_rooms: "r1@resource.example.test, r2@resource.example.test" }, [{ data: read }, { data: {} }]);
    expect((calls[1].jsonBody as { attendees: unknown }).attendees).toEqual([
      { email: "r1@resource.example.test", resource: true, responseStatus: "accepted" },
      { email: "r2@resource.example.test", resource: true },
    ]);
  });

  it("remove_attendees takes guests off and reports an address that was not on the event", async () => {
    const read = { attendees: [{ email: "a@example.com", responseStatus: "accepted" }, { email: "b@example.com" }] };
    const { calls, result } = await update(
      { event_id: "e", remove_attendees: "B@example.com, nobody@example.com", send_updates: "none" },
      [{ data: read }, { data: { id: "e" } }]
    );
    expect(calls[1]).toMatchObject({
      method: "patch",
      params: { sendUpdates: "none" },
      jsonBody: { attendees: [{ email: "a@example.com", responseStatus: "accepted" }] },
    });
    expect(payload(result)).toEqual({ id: "e", not_on_event: ["nobody@example.com"] });
  });

  it("an event with no guests yet takes an add as its first guest", async () => {
    const { calls } = await update({ event_id: "e", add_attendees: "a@example.com" }, [{ data: {} }, { data: {} }]);
    expect((calls[1].jsonBody as { attendees: unknown }).attendees).toEqual([{ email: "a@example.com" }]);
  });

  it.each(["add_attendees", "add_optional_attendees", "add_rooms", "remove_attendees"])(
    "attendees with %s is refused before anything is read",
    async (other) => {
      const { error, calls } = await refused("calendar_update_event", { event_id: "e", attendees: "a@example.com", [other]: "b@example.com" });
      expect(error?.message).toBe(
        `calendar_update_event: give attendees or ${other}, not both; attendees replaces the whole guest list. Nothing was sent.`
      );
      expect(calls).toHaveLength(0);
    }
  );

  it("an address both added and removed is refused", async () => {
    const { error, calls } = await refused("calendar_update_event", {
      event_id: "e",
      add_attendees: "a@example.com",
      remove_attendees: "A@example.com",
    });
    expect(error?.message).toBe("calendar_update_event: a@example.com is both added and removed. Nothing was sent.");
    expect(calls).toHaveLength(0);
  });
});

describe("a guest list Google did not send whole is never patched back (SCRUM-531)", () => {
  const PARTIAL =
    "calendar_update_event: this event's guest list is not fully visible to this account, so guests cannot be added or removed without risking the others; the organizer's account (owner@example.com) can do it. Nothing was sent.";

  it.each(["add_attendees", "add_optional_attendees", "add_rooms", "remove_attendees"])(
    "%s on a list with attendeesOmitted is refused before any write",
    async (field) => {
      const read = { attendeesOmitted: true, organizer: { email: "owner@example.com" }, attendees: [{ email: "me@example.com", self: true }] };
      const { error, calls } = await refused("calendar_update_event", { event_id: "e", [field]: "me@example.com" }, [{ data: read }]);
      expect(error?.message).toBe(PARTIAL);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ method: "get", params: { fields: "attendees,attendeesOmitted,organizer" } });
    }
  );

  it("with no organizer address in the read, the refusal still names the organizer's account", async () => {
    const { error } = await refused("calendar_update_event", { event_id: "e", add_attendees: "a@example.com" }, [
      { data: { attendeesOmitted: true } },
    ]);
    expect(error?.message).toBe(
      "calendar_update_event: this event's guest list is not fully visible to this account, so guests cannot be added or removed without risking the others; the organizer's account can do it. Nothing was sent."
    );
  });

  it("a full list (attendeesOmitted false) is patched back as before", async () => {
    const read = { attendeesOmitted: false, organizer: { email: "owner@example.com" }, attendees: [{ email: "a@example.com", responseStatus: "accepted" }] };
    const { calls } = await update({ event_id: "e", add_attendees: "b@example.com", send_updates: "none" }, [{ data: read }, { data: {} }]);
    expect(calls[1]).toMatchObject({
      method: "patch",
      jsonBody: { attendees: [{ email: "a@example.com", responseStatus: "accepted" }, { email: "b@example.com" }] },
    });
  });

  it("no attendees field and no attendeesOmitted is an empty list", async () => {
    const { calls } = await update({ event_id: "e", add_attendees: "b@example.com", send_updates: "none" }, [{ data: { attendeesOmitted: false } }, { data: {} }]);
    expect((calls[1].jsonBody as { attendees: unknown }).attendees).toEqual([{ email: "b@example.com" }]);
  });
});

describe("the reply carry on an attendees replace is best effort: an old call never does worse than before (SCRUM-531)", () => {
  const STORED = { id: "e", summary: "x" };
  const read = { attendees: [{ email: "a@example.com", responseStatus: "accepted", optional: true }] };
  const args = { event_id: "e", attendees: "a@example.com, b@example.com", send_updates: "none" };
  /** Exactly the patch the tool sent before the carry existed. */
  const BARE_PATCH = {
    service: "calendar",
    resource: "events",
    method: "patch",
    params: { calendarId: "primary", eventId: "e", sendUpdates: "none" },
    jsonBody: { attendees: [{ email: "a@example.com" }, { email: "b@example.com" }] },
  };
  const apiError = (status: number, reason: string, message: string) =>
    new GwsApiError(`API error: {"error":{"code":${status},"message":"${message}","reason":"${reason}"}}`, status, reason, {
      service: "calendar",
      resource: "events",
      pathParams: { calendarId: "primary", eventId: "e" },
    });
  const answer = (r: { content: { text: string }[] }) => JSON.parse(r.content[0].text);

  it("a failed pre-read sends exactly the old patch, and the answer says the replies were not kept", async () => {
    const { client, calls } = scriptedClient([apiError(403, "rateLimitExceeded", "Rate Limit Exceeded"), STORED]);
    const result = await handleCalendar(client, "calendar_update_event", args);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ method: "get", params: { fields: "attendees" } });
    expect(calls[1]).toEqual(BARE_PATCH);
    expect(answer(result)).toEqual({ ...STORED, replies_not_kept: "the guest list could not be read first" });
  });

  it("a carried patch refused with a 400 about attendees is retried once with exactly the old body", async () => {
    const { client, calls } = scriptedClient([read, apiError(400, "invalid", "Invalid attendee responseStatus."), STORED]);
    const result = await handleCalendar(client, "calendar_update_event", args);
    expect(calls).toHaveLength(3);
    expect((calls[1].jsonBody as { attendees: unknown }).attendees).toEqual([
      { email: "a@example.com", optional: true, responseStatus: "accepted" },
      { email: "b@example.com" },
    ]);
    expect(calls[2]).toEqual(BARE_PATCH);
    expect(answer(result)).toEqual({ ...STORED, replies_not_kept: "Google refused the replies; the list was sent without them" });
  });

  it("a carried patch refused with a 403 is retried the same way", async () => {
    const { client, calls } = scriptedClient([read, apiError(403, "forbidden", "Forbidden"), STORED]);
    await handleCalendar(client, "calendar_update_event", args);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual(BARE_PATCH);
  });

  it.each([
    [404, "notFound", "Not Found"],
    [401, "authError", "Invalid Credentials"],
  ])("a %i on the carried patch is not retried", async (status, reason, message) => {
    const refusal = apiError(status, reason, message);
    const { client, calls } = scriptedClient([read, refusal]);
    const error = await handleCalendar(client, "calendar_update_event", args).catch((e: unknown) => e);
    expect(error).toBe(refusal);
    expect(calls).toHaveLength(2);
  });

  it("a refusal of the retry surfaces as it did before, and the bare call is not retried again", async () => {
    const second = apiError(400, "invalid", "Invalid attendee email.");
    const { client, calls } = scriptedClient([read, apiError(400, "invalid", "Invalid attendee responseStatus."), second]);
    const error = await handleCalendar(client, "calendar_update_event", args).catch((e: unknown) => e);
    expect(error).toBe(second);
    expect(calls).toHaveLength(3);
  });

  it("a patch that carried nothing is already the old body, so a 400 is not retried", async () => {
    const refusal = apiError(400, "invalid", "Invalid attendee email.");
    const { client, calls } = scriptedClient([{ attendees: [] }, refusal]);
    const error = await handleCalendar(client, "calendar_update_event", args).catch((e: unknown) => e);
    expect(error).toBe(refusal);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(BARE_PATCH);
  });

  it("a read that also serves a new parameter still fails loudly", async () => {
    const refusal = apiError(403, "rateLimitExceeded", "Rate Limit Exceeded");
    const { client, calls } = scriptedClient([refusal]);
    const error = await handleCalendar(client, "calendar_update_event", { ...args, add_meet: true }).catch((e: unknown) => e);
    expect(error).toBe(refusal);
    expect(calls).toHaveLength(1);
  });
});

describe("Google Meet (SCRUM-531)", () => {
  it("add_meet on update sends a create request with conferenceDataVersion 1", async () => {
    const { calls } = await update({ event_id: "e", add_meet: true, send_updates: "none" }, [{ data: {} }, { data: {} }]);
    expect(calls[0]).toMatchObject({ method: "get", params: { fields: "hangoutLink,conferenceData" } });
    expect(calls[1]).toMatchObject({
      method: "patch",
      params: { calendarId: "primary", eventId: "e", sendUpdates: "none", conferenceDataVersion: 1 },
      jsonBody: { conferenceData: { createRequest: { conferenceSolutionKey: { type: "hangoutsMeet" } } } },
    });
  });

  it("add_meet on update keeps a Meet link the event already has", async () => {
    const { calls } = await update({ event_id: "e", add_meet: true, summary: "s", send_updates: "none" }, [
      { data: { hangoutLink: "https://meet.google.com/abc-defg-hij" } },
      { data: {} },
    ]);
    expect(calls[1].params).not.toHaveProperty("conferenceDataVersion");
    expect(calls[1].jsonBody).toEqual({ summary: "s" });
  });

  it.each([
    ["a code", "abc-defg-hij"],
    ["a link", "https://meet.google.com/abc-defg-hij"],
    ["a link with a query", "https://meet.google.com/abc-defg-hij?authuser=0"],
  ])("meet_url as %s puts that meeting on the event", async (_label, meet_url) => {
    const { calls } = await create({ summary: "x", start: "2027-02-01T10:00:00Z", end: "2027-02-01T11:00:00Z", meet_url });
    expect(calls[0].params).toMatchObject({ conferenceDataVersion: 1 });
    expect((calls[0].jsonBody as Record<string, unknown>).conferenceData).toEqual({
      conferenceSolution: { key: { type: "hangoutsMeet" } },
      conferenceId: "abc-defg-hij",
      entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/abc-defg-hij" }],
    });
  });

  it.each(["abc-defg", "https://example.com/abc-defg-hij", "ABC-DEFG-HIJ1"])("meet_url %j is refused before the request", async (meet_url) => {
    const { error, calls } = await refused("calendar_create_event", { summary: "x", start: "2027-02-01T10:00:00Z", end: "2027-02-01T11:00:00Z", meet_url });
    expect(error?.message).toBe("calendar_create_event: meet_url takes a Google Meet link or code such as abc-defg-hij. Nothing was sent.");
    expect(calls).toHaveLength(0);
  });

  it("add_meet with meet_url is refused", async () => {
    const { error } = await refused("calendar_create_event", {
      summary: "x",
      start: "2027-02-01T10:00:00Z",
      end: "2027-02-01T11:00:00Z",
      add_meet: true,
      meet_url: "abc-defg-hij",
    });
    expect(error?.message).toBe("calendar_create_event: give add_meet or meet_url, not both. Nothing was sent.");
  });
});

describe("reminders, colour, visibility, availability, and guests' permissions (SCRUM-531)", () => {
  const base = { summary: "x", start: "2027-02-01T10:00:00Z", end: "2027-02-01T11:00:00Z" };

  it("each goes out under Google's own name", async () => {
    const { calls } = await create({
      ...base,
      color_id: "5",
      visibility: "private",
      availability: "busy",
      guests_can_modify: true,
      guests_can_invite_others: false,
      guests_can_see_other_guests: false,
    });
    expect(calls[0].jsonBody).toMatchObject({
      colorId: "5",
      visibility: "private",
      transparency: "opaque",
      guestsCanModify: true,
      guestsCanInviteOthers: false,
      guestsCanSeeOtherGuests: false,
    });
  });

  it("use_default_reminders true puts the defaults back; an empty reminders list means none", async () => {
    expect((await create({ ...base, use_default_reminders: true })).calls[0].jsonBody).toMatchObject({ reminders: { useDefault: true } });
    expect((await create({ ...base, reminders: [] })).calls[0].jsonBody).toMatchObject({ reminders: { useDefault: false, overrides: [] } });
  });

  it.each([
    ["six entries", Array.from({ length: 6 }, () => ({ method: "popup", minutes: 1 })), "reminders takes at most 5 entries."],
    ["an sms method", [{ method: "sms", minutes: 10 }], 'reminders[0].method must be "popup" or "email".'],
    ["minutes over four weeks", [{ method: "popup", minutes: 50000 }], "reminders[0].minutes must be a whole number from 0 to 40320 (four weeks)."],
    ["minutes below zero", [{ method: "email", minutes: -1 }], "reminders[0].minutes must be a whole number from 0 to 40320 (four weeks)."],
    ["an entry that is not an object", ["popup"], 'reminders[0] must be an object such as {"method": "popup", "minutes": 10}.'],
  ])("reminders with %s are refused before the request", async (_label, reminders, words) => {
    const { error, calls } = await refused("calendar_create_event", { ...base, reminders });
    expect(error?.message).toBe(`calendar_create_event: ${words} Nothing was sent.`);
    expect(calls).toHaveLength(0);
  });

  it("reminders with use_default_reminders is refused", async () => {
    const { error } = await refused("calendar_create_event", { ...base, reminders: [{ method: "popup", minutes: 5 }], use_default_reminders: true });
    expect(error?.message).toBe("calendar_create_event: give reminders or use_default_reminders, not both. Nothing was sent.");
  });

  it("a false beside its partner is not a contradiction", async () => {
    const { calls } = await create({ ...base, add_meet: false, meet_url: "abc-defg-hij", reminders: [], use_default_reminders: false });
    expect(calls[0].jsonBody).toMatchObject({ conferenceData: { conferenceId: "abc-defg-hij" }, reminders: { useDefault: false, overrides: [] } });
  });

  it("update sends the same fields through the same patch", async () => {
    const { calls } = await update({ event_id: "e", color_id: "11", availability: "free", reminders: [{ method: "popup", minutes: 0 }], send_updates: "none" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: "patch",
      params: { sendUpdates: "none" },
      jsonBody: { colorId: "11", transparency: "transparent", reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 0 }] } },
    });
  });
});

describe("Drive attachments are read before they are attached (SCRUM-531)", () => {
  const base = { summary: "x", start: "2027-02-01T10:00:00Z", end: "2027-02-01T11:00:00Z" };
  const DOC = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
  const meta = { id: DOC, name: "Agenda", mimeType: "application/vnd.google-apps.document", webViewLink: `https://docs.google.com/document/d/${DOC}/edit` };

  it.each([
    ["a file id", DOC],
    ["a Docs link", `https://docs.google.com/document/d/${DOC}/edit?usp=sharing`],
    ["a Drive open link", `https://drive.google.com/open?id=${DOC}`],
    ["a Drive file link", `https://drive.google.com/file/d/${DOC}/view`],
  ])("%s is read with files.get and attached with Google's title, type and link", async (_label, ref) => {
    const { calls } = await create({ ...base, attachments: [ref] }, [{ data: meta }, { data: { id: "evt" } }]);
    expect(calls[0]).toEqual({
      service: "drive",
      resource: "files",
      method: "get",
      params: { fileId: DOC, fields: "id,name,mimeType,webViewLink", supportsAllDrives: true },
    });
    expect(calls[1]).toMatchObject({
      method: "insert",
      params: { supportsAttachments: true },
      jsonBody: { attachments: [{ fileId: DOC, fileUrl: meta.webViewLink, title: "Agenda", mimeType: meta.mimeType }] },
    });
  });

  it("a link that is not Drive's is refused before anything is read", async () => {
    const { error, calls } = await refused("calendar_create_event", { ...base, attachments: ["https://example.com/report.pdf"] });
    expect(error?.message).toBe(
      'calendar_create_event: attachments takes Drive file IDs or Drive links; "https://example.com/report.pdf" is neither. Nothing was sent.'
    );
    expect(calls).toHaveLength(0);
  });

  it("more than 25 files is refused", async () => {
    const { error, calls } = await refused("calendar_create_event", { ...base, attachments: Array.from({ length: 26 }, () => DOC) });
    expect(error?.message).toBe("calendar_create_event: attachments takes at most 25 files. Nothing was sent.");
    expect(calls).toHaveLength(0);
  });

  it("a file the account cannot read refuses the create, leading with the attachment, and no event is made", async () => {
    const missing = new GwsApiError('API error: {"error":{"code":404,"message":"File not found: x.","reason":"notFound"}}', 404, "notFound", {
      service: "drive",
      resource: "files",
      pathParams: { fileId: "1ZZZdesignCheckNotARealFileId0000000" },
    });
    const { client, calls } = scriptedClient([missing, { user: { emailAddress: "me@example.test" } }]);
    const error = (await handleCalendar(client, "calendar_create_event", { ...base, attachments: ["1ZZZdesignCheckNotARealFileId0000000"] }).catch(
      (e: unknown) => e
    )) as GwsApiError;
    expect(error).toBeInstanceOf(GwsApiError);
    expect(error.status).toBe(404);
    expect(error.message).toMatch(
      /^calendar_create_event: the attachment 1ZZZdesignCheckNotARealFileId0000000 could not be read, so the event was not created\. Google Drive has no file or folder with the id 1ZZZdesignCheckNotARealFileId0000000/
    );
    expect(calls.some((c) => c.method === "insert")).toBe(false);
  });

  it("add_attachments keeps the files already attached; remove_attachments takes one off by id or link", async () => {
    const OTHER = "1OtherFileIdOtherFileIdOtherFileId000";
    const stored = { attachments: [{ fileId: OTHER, fileUrl: `https://drive.google.com/open?id=${OTHER}`, title: "Old" }] };
    const added = await update({ event_id: "e", add_attachments: [DOC], send_updates: "none" }, [{ data: meta }, { data: stored }, { data: {} }]);
    expect(added.calls[1]).toMatchObject({ method: "get", params: { fields: "attachments" } });
    expect(added.calls[2]).toMatchObject({
      method: "patch",
      params: { supportsAttachments: true, sendUpdates: "none" },
      jsonBody: { attachments: [stored.attachments[0], { fileId: DOC, fileUrl: meta.webViewLink, title: "Agenda", mimeType: meta.mimeType }] },
    });
    const removed = await update({ event_id: "e", remove_attachments: [`https://drive.google.com/open?id=${OTHER}`], send_updates: "none" }, [
      { data: stored },
      { data: {} },
    ]);
    expect(removed.calls[1]).toMatchObject({ method: "patch", params: { supportsAttachments: true }, jsonBody: { attachments: [] } });
  });

  it("remove_attachments reports a file that was not attached", async () => {
    const { result } = await update({ event_id: "e", remove_attachments: [DOC], send_updates: "none" }, [{ data: {} }, { data: { id: "e" } }]);
    expect(payload(result)).toEqual({ id: "e", not_attached: [DOC] });
  });
});

describe("send_updates governs every path, default all (SCRUM-531)", () => {
  it("an add or a remove defaults to all, like every other change on the tool", async () => {
    const add = await update({ event_id: "e", add_attendees: "a@example.com" }, [{ data: {} }, { data: {} }]);
    expect(add.calls[1].params).toMatchObject({ sendUpdates: "all" });
    const remove = await update({ event_id: "e", remove_attendees: "a@example.com" }, [{ data: {} }, { data: {} }]);
    expect(remove.calls[1].params).toMatchObject({ sendUpdates: "all" });
    const allDay = await create({ summary: "x", start: "2027-02-01", end: "2027-02-02" });
    expect(allDay.calls[0].params).toMatchObject({ sendUpdates: "all" });
  });
});
