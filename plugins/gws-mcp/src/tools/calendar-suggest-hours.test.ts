import { describe, expect, it } from "vitest";
import { fakeClient, payload } from "./fake-client.test-helper.js";
import { handleCalendar } from "./calendar.js";

/* SCRUM-531: calendar_suggest_time's working hours take "HH:mm" as well as a
 * whole hour. A number is read exactly as before, including the
 * working_hours string in the answer. */

// Monday 19 October 2026, in London (UTC+1 until 25 October).
const base = {
  attendees: "a@example.com",
  duration_minutes: 30,
  time_min: "2026-10-19T00:00:00Z",
  time_max: "2026-10-20T00:00:00Z",
  time_zone: "Europe/London",
  max_suggestions: 20,
};
const free = { data: { calendars: { primary: { busy: [] }, "a@example.com": { busy: [] } } } };

async function suggest(args: Record<string, unknown>) {
  const { client } = fakeClient([free]);
  return payload(await handleCalendar(client, "calendar_suggest_time", { ...base, ...args }));
}

describe("calendar_suggest_time working hours in HH:mm (SCRUM-531)", () => {
  it('"09:30" offers no slot before 09:30 local, and the answer names the minutes', async () => {
    const r = await suggest({ working_hours_start: "09:30", working_hours_end: "11:00" });
    expect(r.working_hours).toBe("9:30-11:00");
    const locals = r.suggestions.map((s: { local: string }) => s.local);
    expect(locals).toEqual(["2026-10-19 09:30 to 10:00", "2026-10-19 10:00 to 10:30", "2026-10-19 10:30 to 11:00"]);
  });

  it('an end of "16:45" offers nothing that runs past it, and "24:00" is the end of the day', async () => {
    const late = await suggest({ working_hours_start: 16, working_hours_end: "16:45" });
    expect(late.suggestions.map((s: { local: string }) => s.local)).toEqual(["2026-10-19 16:00 to 16:30"]);
    expect(late.working_hours).toBe("16:00-16:45");
    const night = await suggest({ working_hours_start: "23:00", working_hours_end: "24:00" });
    expect(night.suggestions.map((s: { local: string }) => s.local)).toEqual(["2026-10-19 23:00 to 23:30", "2026-10-19 23:30 to 00:00"]);
  });

  it("whole hours as numbers answer exactly as before", async () => {
    const r = await suggest({ working_hours_start: 9, working_hours_end: 17 });
    expect(r.working_hours).toBe("9:00-17:00");
    const defaults = await suggest({});
    expect(defaults.working_hours).toBe("9:00-17:00");
  });

  it.each([
    [{ working_hours_start: "9:5" }, 'working_hours_start must be a whole hour from 0 to 23 or a time written HH:mm, such as "09:30".'],
    [{ working_hours_start: "24:00" }, 'working_hours_start must be a whole hour from 0 to 23 or a time written HH:mm, such as "09:30".'],
    [{ working_hours_end: "24:30" }, 'working_hours_end must be a whole hour from 1 to 24 or a time written HH:mm up to "24:00", such as "17:30".'],
    [{ working_hours_end: "00:00" }, 'working_hours_end must be a whole hour from 1 to 24 or a time written HH:mm up to "24:00", such as "17:30".'],
    [{ working_hours_start: "10:30", working_hours_end: "10:30" }, "working_hours_end must be after working_hours_start."],
    [{ working_hours_start: 9.5 }, "working_hours_start must be a whole number from 0 to 23."],
  ])("refuses %o before any request", async (override, message) => {
    const { client, calls } = fakeClient([]);
    await expect(handleCalendar(client, "calendar_suggest_time", { ...base, ...override })).rejects.toThrow(`calendar_suggest_time: ${message}`);
    expect(calls).toHaveLength(0);
  });
});
