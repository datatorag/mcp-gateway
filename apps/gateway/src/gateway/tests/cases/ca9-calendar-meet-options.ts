import type { TestCase } from "../types";
import { expectOk, resultJson } from "../result-json";
import { cleanupOk } from "../cleanup";

type Event = {
  id?: string;
  hangoutLink?: string;
  colorId?: string;
  visibility?: string;
  transparency?: string;
  reminders?: { useDefault?: boolean; overrides?: { method?: string; minutes?: number }[] };
};

/**
 * CA9 (Calendar scenario, SCRUM-531): a Meet link added by an update is
 * really on the event, an event made with that link carries the same one,
 * and the reminder, color, visibility, and availability given at creation
 * are what Google stored.
 *
 * Google drops a Meet request on a patch that lacks conferenceDataVersion
 * and answers with no error, so the link is read back with a get rather
 * than trusted from the update's answer. Reminders are popup only: an email
 * reminder would mail the account if an event ever survived to its start,
 * and the guard refuses one.
 *
 * On the sender's own calendar, no guests, send_updates none.
 */
export const ca9CalendarMeetOptions: TestCase = {
  id: "CA9",
  title: "a Meet link added later is on the event and reusable, and reminders, color, visibility, and availability are stored",
  covers: [
    "gws-mcp__calendar_create_event",
    "gws-mcp__calendar_update_event",
    "gws-mcp__calendar_get_event",
    "gws-mcp__calendar_delete_event",
  ],
  accounts: ["sender"],
  timeoutMs: 120_000,
  run: async (ctx) => {
    const create = async (summary: string, extra: Record<string, unknown>) => {
      const created = resultJson<Event>(
        "calendar_create_event",
        await ctx.call(
          "gws-mcp__calendar_create_event",
          { summary, start: "2028-12-07T09:00:00-08:00", end: "2028-12-07T09:30:00-08:00", send_updates: "none", ...extra },
          { as: "sender" }
        )
      );
      const id = created.id;
      if (!id) throw new Error("calendar_create_event returned no id");
      ctx.defer(`delete ${summary}`, async () => {
        cleanupOk(ctx, "gws-mcp__calendar_delete_event", await ctx.call("gws-mcp__calendar_delete_event", { event_id: id, send_updates: "none" }, { as: "sender" }));
      });
      return id;
    };
    const get = async (event_id: string) =>
      resultJson<Event>("calendar_get_event", await ctx.call("gws-mcp__calendar_get_event", { event_id }, { as: "sender" }));

    const first = await create(`[smoke] CA9 options ${ctx.stamp}`, {
      reminders: [{ method: "popup", minutes: 10 }],
      color_id: "5",
      visibility: "private",
      availability: "free",
    });

    const stored = await get(first);
    const overrides = stored.reminders?.overrides ?? [];
    if (stored.reminders?.useDefault !== false || overrides.length !== 1 || overrides[0].method !== "popup" || overrides[0].minutes !== 10) {
      throw new Error(`the stored reminders are ${JSON.stringify(stored.reminders)}, not one popup at 10 minutes`);
    }
    if (stored.colorId !== "5") throw new Error(`the stored color is ${stored.colorId}, not 5`);
    if (stored.visibility !== "private") throw new Error(`the stored visibility is ${stored.visibility}, not private`);
    if (stored.transparency !== "transparent") throw new Error(`the stored transparency is ${stored.transparency}, not transparent (free)`);
    ctx.evidence("reminder popup 10, color 5, visibility private, and availability free are stored");
    if (stored.hangoutLink) throw new Error("the event already has a Meet link before one was added, so the update would prove nothing");

    expectOk("calendar_update_event", await ctx.call("gws-mcp__calendar_update_event", { event_id: first, add_meet: true, send_updates: "none" }, { as: "sender" }));
    const link = await ctx.until(
      "the Meet link to be on the event",
      async () => (await get(first)).hangoutLink,
      { everyMs: 2_000, forMs: 30_000 }
    );
    if (!/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(link)) throw new Error(`the added link is ${link}, not a Meet link`);
    ctx.evidence("add_meet on an update put a Meet link on the event");

    const second = await create(`[smoke] CA9 same link ${ctx.stamp}`, { meet_url: link });
    const reused = await get(second);
    if (reused.hangoutLink !== link) throw new Error(`the event made with meet_url carries ${reused.hangoutLink}, not the link it was given`);
    ctx.evidence("an event made with meet_url carries the same Meet link");
  },
};
