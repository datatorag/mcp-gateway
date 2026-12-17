import type { TestCase } from "../types";
import { expectOk, resultJson } from "../result-json";
import { cleanupOk } from "../cleanup";

type Guest = { email?: string; optional?: boolean; responseStatus?: string };
type RawEvent = { id?: string; attendees?: Guest[] };

/**
 * CA8 (Calendar scenario, SCRUM-531): add_optional_attendees and
 * remove_attendees change the guest list without touching anyone else, and
 * attendees still replaces it.
 *
 * The sender makes an event with the reader as an optional guest, and the
 * reader answers tentative (as CA5 answers), so the reader's entry carries a
 * flag and a response a careless rewrite would lose. The sender then adds
 * itself as an optional guest and takes itself off again; after each step
 * the reader's entry is read from the organizer's side and must still be
 * optional and tentative. Last, the old replace is pinned the other way:
 * attendees naming only the sender drops the reader.
 *
 * Guests are only the runner's own two accounts, every write passes
 * send_updates none, and the event is deleted by a deferred step.
 */
export const ca8CalendarAddAttendees: TestCase = {
  id: "CA8",
  title: "adding and removing a guest keeps the others as they were, and replacing the list drops them",
  covers: [
    "gws-mcp__calendar_create_event",
    "gws-mcp__calendar_respond_to_event",
    "gws-mcp__calendar_update_event",
    "gws-mcp__calendar_delete_event",
    "gws-mcp__gws_run",
  ],
  accounts: ["sender", "reader"],
  distinctAccounts: true,
  timeoutMs: 150_000,
  run: async (ctx) => {
    const reader = ctx.address("reader").toLowerCase();
    const sender = ctx.address("sender").toLowerCase();
    const created = resultJson<{ id?: string }>(
      "calendar_create_event",
      await ctx.call(
        "gws-mcp__calendar_create_event",
        {
          summary: `[smoke] CA8 guests ${ctx.stamp}`,
          start: "2028-12-06T09:00:00-08:00",
          end: "2028-12-06T09:30:00-08:00",
          optional_attendees: ctx.address("reader"),
          send_updates: "none",
        },
        { as: "sender" }
      )
    );
    const event_id = created.id;
    if (!event_id) throw new Error("calendar_create_event returned no id, so there is no guest list to change");
    ctx.defer("delete the event", async () => {
      cleanupOk(ctx, "gws-mcp__calendar_delete_event", await ctx.call("gws-mcp__calendar_delete_event", { event_id, send_updates: "none" }, { as: "sender" }));
    });

    const get = { service: "calendar", resource: "events", method: "get", params: { calendarId: "primary", eventId: event_id } };
    // Two literal roles, not one variable: the role check reads them from source.
    const read = async (as: "sender" | "reader") =>
      resultJson<RawEvent>(
        "gws_run",
        as === "reader"
          ? await ctx.call("gws-mcp__gws_run", get, { as: "reader" })
          : await ctx.call("gws-mcp__gws_run", get, { as: "sender" })
      );
    const guest = (e: RawEvent, address: string) => e.attendees?.find((a) => a.email?.toLowerCase() === address);

    await ctx.until(
      "the invitation to reach the reader's calendar",
      async () => {
        try {
          return (await read("reader")).id ? true : undefined;
        } catch {
          return undefined;
        }
      },
      { everyMs: 3_000, forMs: 60_000 }
    );
    expectOk("calendar_respond_to_event", await ctx.call(
      "gws-mcp__calendar_respond_to_event",
      { event_id, response: "tentative", send_updates: "none" },
      { as: "reader" }
    ));
    await ctx.until(
      "the organizer to see the reader's tentative answer",
      async () => (guest(await read("sender"), reader)?.responseStatus === "tentative" ? true : undefined),
      { everyMs: 3_000, forMs: 45_000 }
    );

    const readerIntact = (e: RawEvent, step: string) => {
      const entry = guest(e, reader);
      if (!entry) throw new Error(`after ${step}, the reader is no longer a guest`);
      if (entry.optional !== true) throw new Error(`after ${step}, the reader is no longer an optional guest`);
      if (entry.responseStatus !== "tentative") throw new Error(`after ${step}, the reader's answer is ${entry.responseStatus}, not tentative`);
    };

    expectOk("calendar_update_event", await ctx.call(
      "gws-mcp__calendar_update_event",
      { event_id, add_optional_attendees: ctx.address("sender"), send_updates: "none" },
      { as: "sender" }
    ));
    const added = await read("sender");
    if (!guest(added, sender)) throw new Error("add_optional_attendees did not put the sender on the guest list");
    readerIntact(added, "adding a guest");
    ctx.evidence("adding a guest kept the reader optional and tentative");

    expectOk("calendar_update_event", await ctx.call(
      "gws-mcp__calendar_update_event",
      { event_id, remove_attendees: ctx.address("sender"), send_updates: "none" },
      { as: "sender" }
    ));
    const removed = await read("sender");
    if (guest(removed, sender)) throw new Error("remove_attendees left the sender on the guest list");
    readerIntact(removed, "removing a guest");
    ctx.evidence("removing a guest kept the reader optional and tentative");

    expectOk("calendar_update_event", await ctx.call(
      "gws-mcp__calendar_update_event",
      { event_id, attendees: ctx.address("sender"), send_updates: "none" },
      { as: "sender" }
    ));
    const replaced = await read("sender");
    if (guest(replaced, reader)) throw new Error("attendees naming only the sender kept the reader, so it no longer replaces the list");
    if (!guest(replaced, sender)) throw new Error("attendees naming the sender did not put the sender on the list");
    ctx.evidence("attendees still replaces the list: naming only the sender dropped the reader");
  },
};
