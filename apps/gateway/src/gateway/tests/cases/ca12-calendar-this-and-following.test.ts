import { describe, expect, it } from "vitest";
import { ca12CalendarThisAndFollowing } from "./ca12-calendar-this-and-following";
import type { ToolResult } from "../types";

/**
 * CA12 against a calendar played in memory, shaped as the plugin answers:
 * the compact listing with recurring_event_id, and this_and_following's
 * answer with the series id and the stored rule. It passes when the trim
 * leaves the first two occurrences, and fails, naming what it saw, when the
 * order is not reversed or a later occurrence survives.
 */
const SERIES = "s3r1es0ca12";
const ids = ["20290109T170000Z", "20290116T170000Z", "20290123T170000Z", "20290130T170000Z"].map((t) => `${SERIES}_${t}`);

function play(opts: { keepsChanged?: boolean; descOrder?: string[] } = {}) {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  let live = ids.map((id) => ({ id, summary: "[smoke] CA12 weekly stamp", recurring_event_id: SERIES }));
  const answer = (value: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
  const ctx = {
    stamp: "stamp",
    call: async (tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      switch (tool) {
        case "gws-mcp__calendar_create_event":
          return answer({ id: SERIES });
        case "gws-mcp__calendar_list_events": {
          const order = args.order_by === "startTimeDesc" ? (opts.descOrder ?? [...live].reverse().map((e) => e.id)) : live.map((e) => e.id);
          return answer({ calendar: "c", timeZone: "UTC", events: order.map((id) => live.find((e) => e.id === id)) });
        }
        case "gws-mcp__calendar_update_event":
          live = live.map((e) => (e.id === args.event_id ? { ...e, summary: String(args.summary) } : e));
          return answer({ id: args.event_id });
        case "gws-mcp__calendar_delete_event": {
          const cut = ids.indexOf(String(args.event_id));
          live = live.filter((e, i) => i < cut || (opts.keepsChanged === true && e.summary.includes("fourth")));
          return answer({ series_id: SERIES, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20290123T165959Z"] });
        }
      }
      throw new Error(`unexpected call ${tool}`);
    },
    until: async <T,>(_what: string, fn: () => Promise<T | undefined>) => {
      const value = await fn();
      if (value === undefined) throw new Error(`gave up waiting: ${_what}`);
      return value;
    },
    defer: () => {},
    evidence: () => {},
  } as unknown as Parameters<typeof ca12CalendarThisAndFollowing.run>[0];
  return { result: ca12CalendarThisAndFollowing.run(ctx), calls };
}

describe("CA12", () => {
  it("passes when this and following from the third occurrence leaves the first two", async () => {
    const { result, calls } = play();
    await expect(result).resolves.toBeUndefined();
    const del = calls.find((c) => c.tool === "gws-mcp__calendar_delete_event")!;
    expect(del.args).toEqual({ event_id: ids[2], this_and_following: true, send_updates: "none" });
    expect(calls.filter((c) => c.tool !== "gws-mcp__calendar_list_events").every((c) => c.args.send_updates === "none")).toBe(true);
  });

  it("fails when startTimeDesc does not reverse the ascending listing", async () => {
    await expect(play({ descOrder: [ids[3], ids[1], ids[2], ids[0]] }).result).rejects.toThrow(/not the ascending listing reversed/);
  });

  it("fails when the changed later occurrence survives the trim", async () => {
    await expect(play({ keepsChanged: true }).result).rejects.toThrow(/the series to list two occurrences/);
  });
});
