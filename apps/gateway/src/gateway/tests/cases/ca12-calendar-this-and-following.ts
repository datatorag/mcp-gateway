import type { TestCase } from "../types";
import { expectOk, firstArray, resultJson } from "../result-json";
import { cleanupOk } from "../cleanup";

type Listed = { id?: string; summary?: string; recurring_event_id?: string };

/**
 * CA12 (Calendar scenario, SCRUM-531 PR 2): order_by startTimeDesc lists a
 * weekly series latest to earliest, and this_and_following on the third
 * occurrence ends the series there.
 *
 * The series is four Tuesdays made by this run with time_zone. A
 * startTimeDesc listing of the window gives its four occurrences in the
 * reverse of the ascending listing. The fourth occurrence is renamed, so the
 * series has a changed occurrence after the point, then calendar_delete_event
 * with this_and_following on the third occurrence leaves exactly the first
 * two: the renamed one goes with the rest. The series is deleted by a
 * deferred step, which also clears anything the trim left behind.
 *
 * On the sender's own calendar, no guests, send_updates none. The listing
 * is filtered to this run's series, so nothing another run left in the
 * window changes the count.
 */
export const ca12CalendarThisAndFollowing: TestCase = {
  id: "CA12",
  title: "a weekly series lists latest to earliest, and this and following from the third occurrence leaves the first two",
  covers: [
    "gws-mcp__calendar_create_event",
    "gws-mcp__calendar_list_events",
    "gws-mcp__calendar_update_event",
    "gws-mcp__calendar_delete_event",
  ],
  accounts: ["sender"],
  timeoutMs: 120_000,
  run: async (ctx) => {
    const summary = `[smoke] CA12 weekly ${ctx.stamp}`;
    const changed = `[smoke] CA12 fourth occurrence ${ctx.stamp}`;
    const created = resultJson<{ id?: string }>(
      "calendar_create_event",
      await ctx.call(
        "gws-mcp__calendar_create_event",
        {
          summary,
          start: "2029-01-09T09:00:00",
          end: "2029-01-09T09:30:00",
          time_zone: "America/Los_Angeles",
          recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4"],
          send_updates: "none",
        },
        { as: "sender" }
      )
    );
    const series = created.id;
    if (!series) throw new Error("calendar_create_event returned no id, so there is no series to read");
    ctx.defer("delete the series", async () => {
      cleanupOk(ctx, "gws-mcp__calendar_delete_event", await ctx.call("gws-mcp__calendar_delete_event", { event_id: series, send_updates: "none" }, { as: "sender" }));
    });

    const window = { time_min: "2029-01-09T00:00:00-08:00", time_max: "2029-02-01T00:00:00-08:00", max_results: 50, max_description_chars: 0 };
    const occurrences = async (order?: "startTimeDesc") => {
      const listed = resultJson("calendar_list_events", await ctx.call(
        "gws-mcp__calendar_list_events",
        { ...window, ...(order ? { order_by: order } : {}) },
        { as: "sender" }
      ));
      return (firstArray(listed) ?? []).map((e) => e as Listed).filter((e) => e.recurring_event_id === series);
    };
    const settle = (what: string, count: number) =>
      ctx.until(what, async () => {
        const seen = await occurrences();
        return seen.length === count ? seen : undefined;
      }, { everyMs: 2_000, forMs: 30_000 });

    const four = await settle("the series to list four occurrences", 4);
    const ascending = four.map((e) => e.id);
    if (ascending.some((id) => !id || id === series)) throw new Error("an occurrence has no id of its own");
    const latestFirst = (await occurrences("startTimeDesc")).map((e) => e.id);
    if (JSON.stringify(latestFirst) !== JSON.stringify([...ascending].reverse())) {
      throw new Error(`startTimeDesc listed the occurrences as ${latestFirst.length} in an order that is not the ascending listing reversed`);
    }
    ctx.evidence("startTimeDesc listed the four occurrences latest to earliest");

    const [, , third, fourth] = four;
    expectOk("calendar_update_event", await ctx.call("gws-mcp__calendar_update_event", { event_id: fourth.id, summary: changed, send_updates: "none" }, { as: "sender" }));
    await ctx.until("the fourth occurrence to carry its new title", async () => {
      const seen = await occurrences();
      return seen.some((e) => e.id === fourth.id && e.summary === changed) ? seen : undefined;
    }, { everyMs: 2_000, forMs: 30_000 });
    ctx.evidence("the fourth occurrence was changed on its own before the delete");

    const deleted = resultJson<{ series_id?: string; recurrence?: string[] }>(
      "calendar_delete_event",
      await ctx.call("gws-mcp__calendar_delete_event", { event_id: third.id, this_and_following: true, send_updates: "none" }, { as: "sender" })
    );
    if (deleted.series_id !== series) throw new Error("this_and_following named a series other than the one this run made");
    if (!(deleted.recurrence ?? []).some((line) => /^RRULE:.*UNTIL=/.test(line) && !/COUNT=/.test(line))) {
      throw new Error("the series' stored rule after this_and_following carries no UNTIL in place of its COUNT");
    }
    const two = await settle("the series to list two occurrences", 2);
    if (JSON.stringify(two.map((e) => e.id)) !== JSON.stringify(ascending.slice(0, 2))) {
      throw new Error("the two occurrences left are not the first two");
    }
    ctx.evidence("this_and_following from the third occurrence left the first two, and the changed fourth went with the rest");
  },
};
