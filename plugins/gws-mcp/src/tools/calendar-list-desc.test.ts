import { describe, expect, it } from "vitest";
import { fakeClient, payload } from "./fake-client.test-helper.js";
import { handleCalendar } from "./calendar.js";

/* calendar_list_events with order_by "startTimeDesc" (SCRUM-531, PR 2).
 *
 * Google has only ascending orders (events.list answers a 400
 * invalidParameter for startTimeDesc, measured live), and reversing one page
 * gives the latest of the earliest N, not the latest N. So the plugin reads
 * the whole window in ascending pages of 250, up to 2,500 events (10 pages),
 * reverses it, and answers the first max_results. Over the cap it refuses
 * (ruled: never a partial list). A page_token is refused, because the
 * answer is the whole window. */

const WINDOW = { time_min: "2028-12-01T00:00:00Z", time_max: "2028-12-31T00:00:00Z" };

const event = (n: number) => ({
  id: `e${n}`,
  summary: `Event ${n}`,
  status: "confirmed",
  start: { dateTime: `2028-12-${String(1 + (n % 28)).padStart(2, "0")}T10:00:00Z` },
  end: { dateTime: `2028-12-${String(1 + (n % 28)).padStart(2, "0")}T10:30:00Z` },
});
const events = (from: number, count: number) => Array.from({ length: count }, (_, i) => event(from + i));
const page = (items: unknown[], nextPageToken?: string) => ({
  data: { summary: "Cal", timeZone: "UTC", items, ...(nextPageToken ? { nextPageToken } : {}) },
});

const PAGE_PARAMS = {
  calendarId: "primary",
  timeMin: WINDOW.time_min,
  timeMax: WINDOW.time_max,
  maxResults: 250,
  singleEvents: true,
  orderBy: "startTime",
};

describe('calendar_list_events order_by "startTimeDesc"', () => {
  it("reads every ascending page of the window, then answers the latest max_results, latest first", async () => {
    const { client, calls } = fakeClient([page(events(1, 250), "p2"), page(events(251, 3))]);
    const result = await handleCalendar(client, "calendar_list_events", { ...WINDOW, order_by: "startTimeDesc", max_results: 3 });
    expect(calls.map((c) => c.params)).toEqual([PAGE_PARAMS, { ...PAGE_PARAMS, pageToken: "p2" }]);
    const answer = payload(result);
    expect(Object.keys(answer)).toEqual(["calendar", "timeZone", "events"]);
    expect(answer.events.map((e: { id: string }) => e.id)).toEqual(["e253", "e252", "e251"]);
  });

  it("answers 20 by default, in the compact shape, with no page token", async () => {
    const { client } = fakeClient([page(events(1, 30))]);
    const answer = payload(await handleCalendar(client, "calendar_list_events", { ...WINDOW, order_by: "startTimeDesc" }));
    expect(answer.events).toHaveLength(20);
    expect(answer.events[0]).toEqual({ id: "e30", summary: "Event 30", start: event(30).start, end: event(30).end });
    expect(answer.events[19].id).toBe("e11");
    expect(answer).not.toHaveProperty("nextPageToken");
  });

  it("sends the query, time zone, updated_min, and show_deleted on every page", async () => {
    const { client, calls } = fakeClient([page(events(1, 250), "p2"), page([])]);
    await handleCalendar(client, "calendar_list_events", {
      ...WINDOW,
      order_by: "startTimeDesc",
      query: "smoke",
      time_zone: "Asia/Tokyo",
      updated_min: "2028-11-01T00:00:00Z",
      show_deleted: true,
    });
    for (const c of calls) {
      expect(c.params).toMatchObject({ q: "smoke", timeZone: "Asia/Tokyo", updatedMin: "2028-11-01T00:00:00Z", showDeleted: true });
    }
  });

  it("with full, answers Google's payload with the items reversed and cut, and no page token", async () => {
    const { client } = fakeClient([page(events(1, 250), "p2"), page(events(251, 2))]);
    const answer = payload(
      await handleCalendar(client, "calendar_list_events", { ...WINDOW, order_by: "startTimeDesc", max_results: 2, full: true })
    );
    expect(answer).toEqual({ summary: "Cal", timeZone: "UTC", items: [event(252), event(251)] });
  });

  it("reads exactly 2,500 events in ten pages and answers", async () => {
    const plan = Array.from({ length: 10 }, (_, i) => page(events(i * 250 + 1, 250), i < 9 ? `p${i + 2}` : undefined));
    const { client, calls } = fakeClient(plan);
    const answer = payload(await handleCalendar(client, "calendar_list_events", { ...WINDOW, order_by: "startTimeDesc", max_results: 1 }));
    expect(calls).toHaveLength(10);
    expect(answer.events.map((e: { id: string }) => e.id)).toEqual(["e2500"]);
  });

  it("over 2,500 events, refuses in words naming the count read, and reads no eleventh page", async () => {
    const plan = Array.from({ length: 11 }, (_, i) => page(events(i * 250 + 1, 250), `p${i + 2}`));
    const { client, calls } = fakeClient(plan);
    await expect(handleCalendar(client, "calendar_list_events", { ...WINDOW, order_by: "startTimeDesc" })).rejects.toThrow(
      "calendar_list_events: startTimeDesc read 2,500 events in this window and more remain, so the latest ones are not known; it reads at most 2,500. A narrower time_min and time_max lists the latest events of a smaller window."
    );
    expect(calls).toHaveLength(10);
  });

  it("refuses page_token before any request", async () => {
    const { client, calls } = fakeClient([]);
    await expect(
      handleCalendar(client, "calendar_list_events", { ...WINDOW, order_by: "startTimeDesc", page_token: "tok" })
    ).rejects.toThrow(
      "calendar_list_events: startTimeDesc reads the whole window, so it takes no page_token; a narrower time_min and time_max reads less."
    );
    expect(calls).toHaveLength(0);
  });

  it("is in the served enum, with a description that names it", async () => {
    const { calendarTools } = await import("./calendar.js");
    const orderBy = calendarTools.find((t) => t.name === "calendar_list_events")!.inputSchema.properties.order_by as {
      enum: string[];
      description: string;
    };
    expect(orderBy.enum).toEqual(["startTime", "startTimeDesc", "updated"]);
    expect(orderBy.description).toContain("startTimeDesc");
  });
});
