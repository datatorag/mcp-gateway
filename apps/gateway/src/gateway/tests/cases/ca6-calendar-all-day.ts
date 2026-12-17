import type { TestCase } from "../types";
import { expectOk, firstArray, resultJson } from "../result-json";
import { cleanupOk } from "../cleanup";

type EventTime = { date?: string; dateTime?: string; timeZone?: string };
type Event = { id?: string; start?: EventTime; end?: EventTime };

/**
 * CA6 (Calendar scenario, SCRUM-531): a start and end written as dates make
 * an all-day event; an update turns it into a timed event and back; and a
 * listing with time_zone writes its times in that zone.
 *
 * Each claim is read back through a different call than the one that made
 * it: the get shows `start.date` with no `start.dateTime` (or the reverse),
 * which is what Google stored, not what the tool echoed. The two directions
 * of the update are the two Google refused before the plugin cleared the
 * other kind's stored field.
 *
 * On the sender's own calendar, no guests, send_updates none.
 */
export const ca6CalendarAllDay: TestCase = {
  id: "CA6",
  title: "a date-only event is all-day, turns timed and back, and a listing shows times in the zone asked for",
  covers: [
    "gws-mcp__calendar_create_event",
    "gws-mcp__calendar_get_event",
    "gws-mcp__calendar_update_event",
    "gws-mcp__calendar_list_events",
    "gws-mcp__calendar_delete_event",
  ],
  accounts: ["sender"],
  run: async (ctx) => {
    const summary = `[smoke] CA6 all day ${ctx.stamp}`;
    const created = resultJson<Event>(
      "calendar_create_event",
      await ctx.call(
        "gws-mcp__calendar_create_event",
        { summary, start: "2028-12-01", end: "2028-12-02", send_updates: "none" },
        { as: "sender" }
      )
    );
    const event_id = created.id;
    if (!event_id) throw new Error("calendar_create_event returned no id, so there is nothing to read back");
    ctx.defer("delete the created event", async () => {
      cleanupOk(ctx, "gws-mcp__calendar_delete_event", await ctx.call("gws-mcp__calendar_delete_event", { event_id, send_updates: "none" }, { as: "sender" }));
    });

    const get = async () =>
      resultJson<Event>("calendar_get_event", await ctx.call("gws-mcp__calendar_get_event", { event_id }, { as: "sender" }));

    const allDay = await get();
    if (allDay.start?.date !== "2028-12-01" || allDay.start?.dateTime !== undefined) {
      throw new Error(`the created event's start is ${JSON.stringify(allDay.start)}, not the all-day date 2028-12-01`);
    }
    if (allDay.end?.date !== "2028-12-02") throw new Error(`the all-day event ends ${JSON.stringify(allDay.end)}, not 2028-12-02`);
    ctx.evidence("dates made an all-day event: start.date is set and start.dateTime is not");

    expectOk("calendar_update_event", await ctx.call(
      "gws-mcp__calendar_update_event",
      {
        event_id,
        start: "2028-12-01T10:00:00",
        end: "2028-12-01T11:00:00",
        time_zone: "America/Los_Angeles",
        send_updates: "none",
      },
      { as: "sender" }
    ));
    const timed = await get();
    if (!timed.start?.dateTime || timed.start.date !== undefined) {
      throw new Error(`after the update to a time, the start is ${JSON.stringify(timed.start)}`);
    }
    if (Date.parse(timed.start.dateTime) !== Date.parse("2028-12-01T18:00:00Z")) {
      throw new Error(`the timed start ${timed.start.dateTime} is not 10:00 in America/Los_Angeles`);
    }
    ctx.evidence("an update turned the all-day event into a timed one at 10:00 Los Angeles time");

    const listed = resultJson("calendar_list_events", await ctx.call(
      "gws-mcp__calendar_list_events",
      { time_min: "2028-12-01T00:00:00Z", time_max: "2028-12-02T12:00:00Z", time_zone: "Asia/Tokyo", max_description_chars: 0 },
      { as: "sender" }
    ));
    const mine = (firstArray(listed) ?? []).find((e) => (e as Event).id === event_id) as Event | undefined;
    if (!mine?.start?.dateTime) throw new Error("the listing in Asia/Tokyo does not carry the event, or carries it with no time");
    if (!mine.start.dateTime.endsWith("+09:00") || Date.parse(mine.start.dateTime) !== Date.parse("2028-12-01T18:00:00Z")) {
      throw new Error(`the listing in Asia/Tokyo wrote the start as ${mine.start.dateTime}, not the same instant at +09:00`);
    }
    ctx.evidence(`a listing with time_zone Asia/Tokyo wrote the start as ${mine.start.dateTime}`);

    expectOk("calendar_update_event", await ctx.call(
      "gws-mcp__calendar_update_event",
      { event_id, start: "2028-12-01", end: "2028-12-02", send_updates: "none" },
      { as: "sender" }
    ));
    const back = await get();
    if (back.start?.date !== "2028-12-01" || back.start?.dateTime !== undefined) {
      throw new Error(`after the update back to a date, the start is ${JSON.stringify(back.start)}`);
    }
    ctx.evidence("an update turned it back into an all-day event");
  },
};
