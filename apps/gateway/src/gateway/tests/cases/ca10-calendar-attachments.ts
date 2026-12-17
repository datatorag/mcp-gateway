import type { TestCase } from "../types";
import { expectOk, firstArray, resultJson, resultText } from "../result-json";
import { MISSING_DRIVE_FILE } from "../send-guard";
import { cleanupOk } from "../cleanup";

type Event = { id?: string; summary?: string; attachments?: { fileId?: string; title?: string; fileUrl?: string }[] };

/**
 * CA10 (Calendar scenario, SCRUM-531): a Drive file attaches with Google's
 * own title and id, a file the account cannot read is refused in words with
 * no event made, and remove_attachments takes the file off.
 *
 * Google itself stores a made-up Drive id without a word, so the refusal is
 * the plugin's, and the window is listed afterwards to show nothing was
 * created. The only files named are the doc fixture and the one id that
 * names nothing (NF1 to NF4 prove it missing); the guard allows no other.
 * Attaching does not share the file, and there are no guests.
 *
 * On the sender's own calendar, send_updates none.
 */
export const ca10CalendarAttachments: TestCase = {
  id: "CA10",
  title: "a Drive file attaches with its own title, an unreadable one is refused with nothing made, and a file comes off again",
  covers: [
    "gws-mcp__calendar_create_event",
    "gws-mcp__calendar_get_event",
    "gws-mcp__calendar_update_event",
    "gws-mcp__calendar_list_events",
    "gws-mcp__calendar_delete_event",
  ],
  accounts: ["sender"],
  fixtures: ["doc"],
  run: async (ctx) => {
    const doc = ctx.fixture("doc");
    const start = "2028-12-08T09:00:00-08:00";
    const end = "2028-12-08T09:30:00-08:00";
    const created = resultJson<Event>(
      "calendar_create_event",
      await ctx.call(
        "gws-mcp__calendar_create_event",
        { summary: `[smoke] CA10 attached ${ctx.stamp}`, start, end, attachments: [doc], send_updates: "none" },
        { as: "sender" }
      )
    );
    const event_id = created.id;
    if (!event_id) throw new Error("calendar_create_event returned no id, so there is no attachment to read");
    ctx.defer("delete the event", async () => {
      cleanupOk(ctx, "gws-mcp__calendar_delete_event", await ctx.call("gws-mcp__calendar_delete_event", { event_id, send_updates: "none" }, { as: "sender" }));
    });
    const get = async () =>
      resultJson<Event>("calendar_get_event", await ctx.call("gws-mcp__calendar_get_event", { event_id }, { as: "sender" }));

    const attached = (await get()).attachments ?? [];
    if (attached.length !== 1 || attached[0].fileId !== doc) {
      throw new Error(`the event carries ${attached.length} attachment(s), not the doc fixture alone`);
    }
    if (!attached[0].title) throw new Error("the attachment has no title, so it was not filled from Drive");
    ctx.evidence("the doc fixture is attached with its Drive id and a title read from Drive");

    const refusedSummary = `[smoke] CA10 refused ${ctx.stamp}`;
    const refused = await ctx.call(
      "gws-mcp__calendar_create_event",
      { summary: refusedSummary, start, end, attachments: [MISSING_DRIVE_FILE], send_updates: "none" },
      { as: "sender" }
    );
    const words = resultText(refused);
    if (!refused.isError) throw new Error("a made-up Drive file was accepted, so an event may have been made with it");
    if (!words.includes("could not be read, so the event was not created")) {
      throw new Error(`the refusal does not say the attachment stopped the create: ${words.slice(0, 200)}`);
    }
    const listed = resultJson("calendar_list_events", await ctx.call(
      "gws-mcp__calendar_list_events",
      { time_min: start, time_max: end, max_description_chars: 0 },
      { as: "sender" }
    ));
    if ((firstArray(listed) ?? []).some((e) => (e as Event).summary === refusedSummary)) {
      throw new Error("the refused create left an event in the window");
    }
    ctx.evidence("a file the account cannot read was refused in words, and the window lists no event for it");

    expectOk("calendar_update_event", await ctx.call(
      "gws-mcp__calendar_update_event",
      { event_id, remove_attachments: [doc], send_updates: "none" },
      { as: "sender" }
    ));
    const after = (await get()).attachments ?? [];
    if (after.length !== 0) throw new Error(`after remove_attachments the event still carries ${after.length} attachment(s)`);
    ctx.evidence("remove_attachments took the file off");
  },
};
