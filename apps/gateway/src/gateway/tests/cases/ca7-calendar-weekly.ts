import type { TestCase } from "../types";
import { expectOk, firstArray, resultJson } from "../result-json";
import { cleanupOk } from "../cleanup";

type Listed = { id?: string; summary?: string; recurring_event_id?: string };

/**
 * CA7 (Calendar scenario, SCRUM-531): a weekly series made with time_zone
 * lists as its three occurrences, each carrying the series ID; the
 * occurrence ID reaches one occurrence and the series ID reaches them all.
 *
 * An update of one occurrence changes only its title, read back from the
 * listing beside the two it did not touch. A delete of one occurrence leaves
 * two. A delete of the series leaves none. The series is deleted by a
 * deferred step too, so a failure halfway leaves nothing behind.
 *
 * On the sender's own calendar, no guests, send_updates none.
 */
export const ca7CalendarWeekly: TestCase = {
  id: "CA7",
  title: "a weekly series lists each occurrence with its series, and an occurrence or the series is reached by its id",
  covers: [
    "gws-mcp__calendar_create_event",
    "gws-mcp__calendar_list_events",
    "gws-mcp__calendar_update_event",
    "gws-mcp__calendar_delete_event",
  ],
  accounts: ["sender"],
  timeoutMs: 120_000,
  run: async (ctx) => {
    const summary = `[smoke] CA7 weekly ${ctx.stamp}`;
    const changed = `[smoke] CA7 one occurrence ${ctx.stamp}`;
    const created = resultJson<{ id?: string; recurrence?: string[] }>(
      "calendar_create_event",
      await ctx.call(
        "gws-mcp__calendar_create_event",
        {
          summary,
          start: "2028-12-05T09:00:00",
          end: "2028-12-05T09:30:00",
          time_zone: "America/Los_Angeles",
          recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=3"],
          send_updates: "none",
        },
        { as: "sender" }
      )
    );
    const series = created.id;
    if (!series) throw new Error("calendar_create_event returned no id, so there is no series to read");
    let seriesDeleted = false;
    ctx.defer("delete the series", async () => {
      if (seriesDeleted) return;
      cleanupOk(ctx, "gws-mcp__calendar_delete_event", await ctx.call("gws-mcp__calendar_delete_event", { event_id: series, send_updates: "none" }, { as: "sender" }));
    });

    const occurrences = async () => {
      const listed = resultJson("calendar_list_events", await ctx.call(
        "gws-mcp__calendar_list_events",
        { time_min: "2028-12-05T00:00:00-08:00", time_max: "2028-12-20T00:00:00-08:00", max_description_chars: 0 },
        { as: "sender" }
      ));
      return (firstArray(listed) ?? []).map((e) => e as Listed).filter((e) => e.recurring_event_id === series);
    };
    const settle = (what: string, count: number) =>
      ctx.until(what, async () => {
        const seen = await occurrences();
        return seen.length === count ? seen : undefined;
      }, { everyMs: 2_000, forMs: 30_000 });

    const three = await settle("the series to list three occurrences", 3);
    ctx.evidence("the series lists three occurrences, each carrying recurring_event_id");
    const [, second, third] = three;
    if (!second.id || !third.id || second.id === series) throw new Error("an occurrence has no id of its own");

    expectOk("calendar_update_event", await ctx.call("gws-mcp__calendar_update_event", { event_id: second.id, summary: changed, send_updates: "none" }, { as: "sender" }));
    const afterUpdate = await ctx.until("the one occurrence to carry its new title", async () => {
      const seen = await occurrences();
      return seen.some((e) => e.summary === changed) ? seen : undefined;
    }, { everyMs: 2_000, forMs: 30_000 });
    const renamed = afterUpdate.filter((e) => e.summary === changed).map((e) => e.id);
    if (renamed.length !== 1 || renamed[0] !== second.id) {
      throw new Error(`the update of one occurrence renamed ${renamed.length} occurrence(s)`);
    }
    if (afterUpdate.filter((e) => e.summary === summary).length !== 2) {
      throw new Error("the occurrences the update did not name no longer carry the series title");
    }
    ctx.evidence("an update by an occurrence id changed that occurrence only");

    expectOk("calendar_delete_event", await ctx.call("gws-mcp__calendar_delete_event", { event_id: third.id, send_updates: "none" }, { as: "sender" }));
    const two = await settle("one occurrence to leave the listing", 2);
    if (two.some((e) => e.id === third.id)) throw new Error("the deleted occurrence is still listed");
    ctx.evidence("a delete by an occurrence id left the other two");

    expectOk("calendar_delete_event", await ctx.call("gws-mcp__calendar_delete_event", { event_id: series, send_updates: "none" }, { as: "sender" }));
    seriesDeleted = true;
    await settle("the series to leave the listing", 0);
    ctx.evidence("a delete by the series id left none");
  },
};
