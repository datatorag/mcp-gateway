import type { TestCase } from "../types";
import { resultJson } from "../result-json";

type Suggested = {
  working_hours?: string;
  checked?: string[];
  suggestions?: { start: string; end: string; local: string }[];
};

/**
 * CA11 (Calendar scenario, SCRUM-531): calendar_suggest_time takes working
 * hours as HH:mm, and offers no slot before a 09:30 start.
 *
 * Read only. The window opens at 08:00 local, before the working day, so a
 * tool that ignored the minutes would offer 09:00; the control is that 09:30
 * itself is offered, so a tool that suggested nothing cannot pass. The day is
 * far enough out that the sender's calendar is empty.
 */
export const ca11CalendarSuggestMinutes: TestCase = {
  id: "CA11",
  title: "suggested times respect a working day that starts at half past",
  covers: ["gws-mcp__calendar_suggest_time"],
  accounts: ["sender", "reader"],
  run: async (ctx) => {
    const answer = resultJson<Suggested>(
      "calendar_suggest_time",
      await ctx.call(
        "gws-mcp__calendar_suggest_time",
        {
          attendees: ctx.address("reader"),
          duration_minutes: 30,
          time_min: "2028-12-11T08:00:00-08:00",
          time_max: "2028-12-11T13:00:00-08:00",
          time_zone: "America/Los_Angeles",
          working_hours_start: "09:30",
          working_hours_end: "12:00",
          max_suggestions: 20,
        },
        { as: "sender" }
      )
    );
    if (answer.working_hours !== "9:30-12:00") throw new Error(`the answer reads the working day as ${answer.working_hours}, not 9:30-12:00`);
    if (!(answer.checked ?? []).includes("primary")) throw new Error("the account's own calendar was not checked");
    const locals = (answer.suggestions ?? []).map((s) => s.local);
    ctx.evidence(`offered ${JSON.stringify(locals)}`);
    const early = locals.filter((l) => l.slice(11, 16) < "09:30");
    if (early.length > 0) throw new Error(`slots before 09:30 were offered: ${early.join("; ")}`);
    if (!locals.some((l) => l.startsWith("2028-12-11 09:30"))) {
      throw new Error("09:30 itself is not offered, so the day is not free and the check above proves nothing");
    }
    ctx.evidence("the first slot starts at 09:30 and nothing earlier is offered");
  },
};
