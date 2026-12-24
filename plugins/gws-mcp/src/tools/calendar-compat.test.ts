import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeClient } from "./fake-client.test-helper.js";
import { handleCalendar } from "./calendar.js";

/* SCRUM-531, the compatibility rule: every existing parameter keeps its name
 * and meaning, every answer key keeps its name and type, and a call that
 * works today returns at least what it returns today.
 *
 * Each call below is made the old way, with the argument sets the runner's
 * calendar cases (D5, CA2, CA5) and a typical Meet invitation use. The
 * request is pinned deep-equal to what the tool sent before SCRUM-531, and
 * the answer is pinned to exactly what the fake client returned, so no key
 * is added to or taken from a create or update answer.
 *
 * Three named exceptions, all ruled: an update that changes a timed start or
 * end also sends "date": null beside each dateTime (Google's answer is
 * unchanged; it is what lets an all-day event become timed), and an update
 * that replaces the guest list reads the list first so a guest who stays
 * keeps their response and optional flag, and a Meet's requestId is a random
 * id rather than the time, which two calls could share. Each is pinned here
 * as a change. */

const STORED = {
  kind: "calendar#event",
  id: "evt1",
  status: "confirmed",
  summary: "[smoke] round trip",
  start: { dateTime: "2028-11-14T10:00:00-08:00", timeZone: "UTC" },
  end: { dateTime: "2028-11-14T10:30:00-08:00", timeZone: "UTC" },
  htmlLink: "https://www.google.com/calendar/event?eid=x",
};

async function call(tool: string, args: Record<string, unknown>, plan: Array<{ data?: unknown }>) {
  const { client, calls } = fakeClient(plan);
  const result = await handleCalendar(client, tool, args);
  return { calls, text: result.content[0].text };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("calendar_create_event called the old way (SCRUM-531 compatibility)", () => {
  it("D5's arguments send today's request and answer exactly what Google returned", async () => {
    const { calls, text } = await call(
      "calendar_create_event",
      {
        summary: "[smoke] round trip",
        start: "2028-11-14T10:00:00-08:00",
        end: "2028-11-14T10:30:00-08:00",
        description: "Created by the smoke suite and deleted in the same run.",
        send_updates: "none",
      },
      [{ data: STORED }]
    );
    expect(calls).toEqual([
      {
        service: "calendar",
        resource: "events",
        method: "insert",
        params: { calendarId: "primary", sendUpdates: "none" },
        jsonBody: {
          summary: "[smoke] round trip",
          description: "Created by the smoke suite and deleted in the same run.",
          start: { dateTime: "2028-11-14T10:00:00-08:00" },
          end: { dateTime: "2028-11-14T10:30:00-08:00" },
        },
      },
    ]);
    expect(text).toBe(JSON.stringify(STORED, null, 2));
  });

  it("CA5's arguments (one guest) send the guest as a bare email, as today", async () => {
    const { calls, text } = await call(
      "calendar_create_event",
      {
        summary: "[smoke] CA5 invitation",
        start: "2028-11-22T09:00:00-08:00",
        end: "2028-11-22T09:30:00-08:00",
        attendees: "reader@example.test",
        send_updates: "none",
      },
      [{ data: STORED }]
    );
    expect(calls).toEqual([
      {
        service: "calendar",
        resource: "events",
        method: "insert",
        params: { calendarId: "primary", sendUpdates: "none" },
        jsonBody: {
          summary: "[smoke] CA5 invitation",
          start: { dateTime: "2028-11-22T09:00:00-08:00" },
          end: { dateTime: "2028-11-22T09:30:00-08:00" },
          attendees: [{ email: "reader@example.test" }],
        },
      },
    ]);
    expect(text).toBe(JSON.stringify(STORED, null, 2));
  });

  it("a Meet invitation with a location and two guests, send_updates left out, is today's request", async () => {
    const { calls, text } = await call(
      "calendar_create_event",
      {
        summary: "Planning",
        start: "2027-02-01T10:00:00-08:00",
        end: "2027-02-01T10:30:00-08:00",
        attendees: "a@example.test, b@example.test",
        location: "Room 4",
        add_meet: true,
        calendar_id: "team@example.test",
      },
      [{ data: STORED }]
    );
    expect(calls).toEqual([
      {
        service: "calendar",
        resource: "events",
        method: "insert",
        params: { calendarId: "team@example.test", sendUpdates: "all", conferenceDataVersion: 1 },
        jsonBody: {
          summary: "Planning",
          location: "Room 4",
          start: { dateTime: "2027-02-01T10:00:00-08:00" },
          end: { dateTime: "2027-02-01T10:30:00-08:00" },
          attendees: [{ email: "a@example.test" }, { email: "b@example.test" }],
          conferenceData: {
            createRequest: {
              requestId: expect.stringMatching(/^meet-[0-9a-f-]{36}$/),
              conferenceSolutionKey: { type: "hangoutsMeet" },
            },
          },
        },
      },
    ]);
    expect(text).toBe(JSON.stringify(STORED, null, 2));
  });
});

describe("a Meet's request id", () => {
  it("differs between two events created in the same millisecond", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
    const id = async () => {
      const { calls } = await call(
        "calendar_create_event",
        { summary: "x", start: "2027-02-01T10:00:00-08:00", end: "2027-02-01T10:30:00-08:00", add_meet: true, send_updates: "none" },
        [{ data: STORED }]
      );
      return (calls[0].jsonBody as { conferenceData: { createRequest: { requestId: string } } }).conferenceData.createRequest.requestId;
    };
    expect(await id()).not.toBe(await id());
  });
});

describe("calendar_update_event called the old way (SCRUM-531 compatibility)", () => {
  it("CA2's arguments send today's patch and answer exactly what Google returned", async () => {
    const { calls, text } = await call(
      "calendar_update_event",
      { event_id: "evt1", summary: "[smoke] CA2 after", send_updates: "none" },
      [{ data: STORED }]
    );
    expect(calls).toEqual([
      {
        service: "calendar",
        resource: "events",
        method: "patch",
        params: { calendarId: "primary", eventId: "evt1", sendUpdates: "none" },
        jsonBody: { summary: "[smoke] CA2 after" },
      },
    ]);
    expect(text).toBe(JSON.stringify(STORED, null, 2));
  });

  it("description and location alone, send_updates left out, are today's patch", async () => {
    const { calls } = await call(
      "calendar_update_event",
      { event_id: "evt1", description: "Agenda", location: "Room 9" },
      [{ data: STORED }]
    );
    expect(calls).toEqual([
      {
        service: "calendar",
        resource: "events",
        method: "patch",
        params: { calendarId: "primary", eventId: "evt1", sendUpdates: "all" },
        jsonBody: { description: "Agenda", location: "Room 9" },
      },
    ]);
  });

  it('NAMED CHANGE: a timed start and end also send "date": null, and nothing else changes', async () => {
    const { calls, text } = await call(
      "calendar_update_event",
      { event_id: "evt1", start: "2028-11-14T11:00:00-08:00", end: "2028-11-14T11:30:00-08:00", send_updates: "none" },
      [{ data: STORED }]
    );
    expect(calls).toEqual([
      {
        service: "calendar",
        resource: "events",
        method: "patch",
        params: { calendarId: "primary", eventId: "evt1", sendUpdates: "none" },
        jsonBody: {
          start: { dateTime: "2028-11-14T11:00:00-08:00", date: null },
          end: { dateTime: "2028-11-14T11:30:00-08:00", date: null },
        },
      },
    ]);
    expect(text).toBe(JSON.stringify(STORED, null, 2));
  });

  it("NAMED CHANGE: attendees still replaces the list, and a guest who stays keeps their response and optional flag", async () => {
    const read = {
      attendees: [
        { email: "a@example.test", responseStatus: "accepted", comment: "see you" },
        { email: "B@example.test", optional: true, responseStatus: "tentative" },
        { email: "gone@example.test", responseStatus: "declined" },
      ],
    };
    const { calls, text } = await call(
      "calendar_update_event",
      { event_id: "evt1", attendees: "a@example.test, b@example.test, new@example.test", send_updates: "none" },
      [{ data: read }, { data: STORED }]
    );
    expect(calls[0]).toEqual({
      service: "calendar",
      resource: "events",
      method: "get",
      params: { calendarId: "primary", eventId: "evt1", fields: "attendees" },
    });
    expect(calls[1]).toEqual({
      service: "calendar",
      resource: "events",
      method: "patch",
      params: { calendarId: "primary", eventId: "evt1", sendUpdates: "none" },
      jsonBody: {
        // Still a replace: gone@ is dropped and the order is the caller's.
        attendees: [
          { email: "a@example.test", responseStatus: "accepted" },
          { email: "b@example.test", optional: true, responseStatus: "tentative" },
          { email: "new@example.test" },
        ],
      },
    });
    expect(calls).toHaveLength(2);
    expect(text).toBe(JSON.stringify(STORED, null, 2));
  });
});

describe("calendar_list_events called the old way (SCRUM-531 compatibility)", () => {
  const items = [
    {
      id: "single",
      summary: "One-off",
      status: "confirmed",
      start: { dateTime: "2028-11-14T10:00:00-08:00" },
      end: { dateTime: "2028-11-14T10:30:00-08:00" },
      organizer: { email: "me@example.test" },
    },
    {
      id: "series_20281114T180000Z",
      summary: "Weekly",
      status: "confirmed",
      start: { dateTime: "2028-11-14T10:00:00-08:00", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2028-11-14T10:30:00-08:00", timeZone: "America/Los_Angeles" },
      organizer: { email: "me@example.test" },
      recurringEventId: "series",
      hangoutLink: "https://meet.google.com/abc-defg-hij",
    },
  ];

  it("D5's listing sends today's request", async () => {
    const { calls } = await call(
      "calendar_list_events",
      { time_min: "2028-11-14T10:00:00-08:00", time_max: "2028-11-14T10:30:00-08:00", max_description_chars: 0 },
      [{ data: { summary: "Cal", timeZone: "UTC", items } }]
    );
    expect(calls).toEqual([
      {
        service: "calendar",
        resource: "events",
        method: "list",
        params: {
          calendarId: "primary",
          timeMin: "2028-11-14T10:00:00-08:00",
          timeMax: "2028-11-14T10:30:00-08:00",
          maxResults: 20,
          singleEvents: true,
          orderBy: "startTime",
        },
      },
    ]);
  });

  it("the compact answer keeps every key and type it had; the one new key is recurring_event_id", async () => {
    const { text } = await call("calendar_list_events", { max_description_chars: 0 }, [
      { data: { summary: "Cal", timeZone: "UTC", items } },
    ]);
    const answer = JSON.parse(text);
    expect(Object.keys(answer)).toEqual(["calendar", "timeZone", "events"]);
    expect(answer.calendar).toBe("Cal");
    expect(answer.timeZone).toBe("UTC");
    expect(answer.events[0]).toEqual({
      id: "single",
      summary: "One-off",
      start: { dateTime: "2028-11-14T10:00:00-08:00" },
      end: { dateTime: "2028-11-14T10:30:00-08:00" },
      organizer: "me@example.test",
    });
    const { recurring_event_id, ...existing } = answer.events[1];
    expect(existing).toEqual({
      id: "series_20281114T180000Z",
      summary: "Weekly",
      start: { dateTime: "2028-11-14T10:00:00-08:00", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2028-11-14T10:30:00-08:00", timeZone: "America/Los_Angeles" },
      organizer: "me@example.test",
      join_link: "https://meet.google.com/abc-defg-hij",
      recurring: true,
    });
    expect(recurring_event_id).toBe("series");
  });

  it("full still answers Google's payload untouched", async () => {
    const data = { summary: "Cal", timeZone: "UTC", items };
    const { text } = await call("calendar_list_events", { full: true }, [{ data }]);
    expect(text).toBe(JSON.stringify(data, null, 2));
  });

  /* PR 2 widens order_by with startTimeDesc. The two orders a caller could
   * name before send the request and answer they sent on main, captured by
   * running main's handler with these arguments. */
  it('order_by "startTime" with a query and max_results sends main\'s one request and answers main\'s text', async () => {
    const { calls, text } = await call(
      "calendar_list_events",
      { time_min: "2028-11-14T00:00:00Z", time_max: "2028-11-21T00:00:00Z", order_by: "startTime", max_results: 5, query: "smoke" },
      [{ data: { summary: "Cal", timeZone: "UTC", items: [], nextPageToken: "tok" } }]
    );
    expect(calls).toEqual([
      {
        service: "calendar",
        resource: "events",
        method: "list",
        params: {
          calendarId: "primary",
          timeMin: "2028-11-14T00:00:00Z",
          timeMax: "2028-11-21T00:00:00Z",
          maxResults: 5,
          singleEvents: true,
          orderBy: "startTime",
          q: "smoke",
        },
      },
    ]);
    expect(text).toBe('{\n  "calendar": "Cal",\n  "timeZone": "UTC",\n  "events": [],\n  "nextPageToken": "tok"\n}');
  });

  it('order_by "updated" with a page_token sends main\'s one request and answers main\'s text', async () => {
    const { calls, text } = await call(
      "calendar_list_events",
      { time_min: "2028-11-14T00:00:00Z", time_max: "2028-11-21T00:00:00Z", order_by: "updated", page_token: "tok" },
      [{ data: { summary: "Cal", timeZone: "UTC", items: [] } }]
    );
    expect(calls).toEqual([
      {
        service: "calendar",
        resource: "events",
        method: "list",
        params: {
          calendarId: "primary",
          timeMin: "2028-11-14T00:00:00Z",
          timeMax: "2028-11-21T00:00:00Z",
          maxResults: 20,
          singleEvents: true,
          orderBy: "updated",
          pageToken: "tok",
        },
      },
    ]);
    expect(text).toBe('{\n  "calendar": "Cal",\n  "timeZone": "UTC",\n  "events": []\n}');
  });

  it("an order_by no version takes is still refused before any request, in words main's test reads", async () => {
    const { client, calls } = fakeClient([]);
    await expect(handleCalendar(client, "calendar_list_events", { order_by: "created" })).rejects.toThrow(
      /order_by must be "startTime" or "updated"/
    );
    expect(calls).toHaveLength(0);
  });
});

describe("calendar_delete_event called the old way (PR 2 compatibility)", () => {
  /* Captured by running main's handler: one events.delete, and the same
   * text answer. this_and_following is opt-in, so false is the old call. */
  const OLD_ANSWER = "Event deleted successfully.";

  it.each([
    ["D5's and CA7's arguments", { event_id: "evt1", send_updates: "none" }, { calendarId: "primary", eventId: "evt1", sendUpdates: "none" }],
    [
      "an occurrence id on another calendar, send_updates left out",
      { event_id: "series_20281114T180000Z", calendar_id: "team@example.test" },
      { calendarId: "team@example.test", eventId: "series_20281114T180000Z", sendUpdates: "all" },
    ],
    [
      "this_and_following false",
      { event_id: "series_20281114T180000Z", this_and_following: false, send_updates: "none" },
      { calendarId: "primary", eventId: "series_20281114T180000Z", sendUpdates: "none" },
    ],
  ])("%s send main's one delete and answer main's text", async (_label, args, params) => {
    const { calls, text } = await call("calendar_delete_event", args, [{ data: undefined }]);
    expect(calls).toEqual([{ service: "calendar", resource: "events", method: "delete", params }]);
    expect(text).toBe(OLD_ANSWER);
  });
});
