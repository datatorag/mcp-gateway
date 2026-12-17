import { describe, expect, it } from "vitest";
import { ca6CalendarAllDay } from "./ca6-calendar-all-day";
import type { ToolResult } from "../types";

/**
 * CA6 fails AT a refused update, naming the tool and the refusal. Before,
 * it discarded the update's answer, read the event back unchanged, and
 * reported that the event "stayed all-day" when the gateway had refused the
 * update as an unknown argument.
 */
function run(update: ToolResult) {
  const calls: string[] = [];
  const allDay = { id: "e1", start: { date: "2028-12-01" }, end: { date: "2028-12-02" } };
  const answer = (value: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
  const ctx = {
    stamp: "stamp",
    call: async (tool: string) => {
      calls.push(tool);
      if (tool === "gws-mcp__calendar_create_event") return answer({ id: "e1" });
      if (tool === "gws-mcp__calendar_get_event") return answer(allDay);
      if (tool === "gws-mcp__calendar_update_event") return update;
      throw new Error(`unexpected call ${tool}`);
    },
    defer: () => {},
    evidence: () => {},
  } as unknown as Parameters<typeof ca6CalendarAllDay.run>[0];
  return { result: ca6CalendarAllDay.run(ctx), calls };
}

describe("CA6 with a refused update", () => {
  it("fails at the update, naming calendar_update_event and the refusal's words", async () => {
    const refused: ToolResult = {
      content: [{ type: "text", text: 'unknown argument "time_zone" for calendar_update_event' }],
      isError: true,
    };
    const { result, calls } = run(refused);
    await expect(result).rejects.toThrow(/calendar_update_event answered with an error: unknown argument/);
    // Stopped at the update: nothing read back after it.
    expect(calls.at(-1)).toBe("gws-mcp__calendar_update_event");
  });
});
