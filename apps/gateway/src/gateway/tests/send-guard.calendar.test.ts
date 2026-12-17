/**
 * The send guard's calendar rules for the event fields of SCRUM-531. Every
 * rule gets a refusal and, where it could be met trivially, a control it
 * allows. The addresses and ids are invented.
 *
 *  1. every attendee-carrying argument is read, and holds only the reader or
 *     the configured sender (the sender is new, and calendar-only);
 *  2. an argument the guard has no rule for is refused;
 *  3. send_updates none stays required (send-guard.test.ts pins it too);
 *  4. update and delete reach only an event this run created, or an
 *     occurrence of one;
 *  5. attachments name only the doc fixture;
 *  6. no email reminders.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  CALENDAR_ARGUMENTS,
  checkSend,
  MISSING_DRIVE_FILE,
  newCalendarCreated,
  recordCalendarCreated,
  type CalendarScope,
  type GuardLookups,
} from "./send-guard";
import { makeContextParts } from "./execute";
import { parseFixtureMap } from "./fixtures";

const READER = "reader@example.test";
const SENDER = "sender@example.test";
const STRANGER = "someone.else@example.test";
const OWN = "abc123def456ghi789";
const DOC = "1DocFixtureIdDocFixtureIdDocFixture00";

const lookups = (): GuardLookups => ({
  readDraft: vi.fn().mockResolvedValue(null),
  readMessage: vi.fn().mockResolvedValue(null),
});

function scope(): CalendarScope {
  const created = newCalendarCreated();
  created.add(OWN);
  return { created, doc: DOC };
}

const check = (name: string, args: Record<string, unknown>, calendar: CalendarScope | null = scope()) =>
  checkSend(`gws-mcp__${name}`, { send_updates: "none", ...args }, {
    readerEmail: READER,
    senderEmail: SENDER,
    lookups: lookups(),
    calendar: calendar ?? undefined,
  });

const reason = async (p: Promise<{ ok: boolean; reason?: string }>) => {
  const verdict = await p;
  return verdict.ok ? "ok" : (verdict as { reason: string }).reason;
};

const EVENT = { summary: "[smoke] x", start: "2028-12-01", end: "2028-12-02" };
const ATTENDEE_FIELDS_CREATE = ["attendees", "optional_attendees", "rooms"] as const;
const ATTENDEE_FIELDS_UPDATE = ["attendees", "add_attendees", "add_optional_attendees", "add_rooms", "remove_attendees"] as const;

describe("rule 1: every attendee field holds only the reader or the sender", () => {
  it.each(ATTENDEE_FIELDS_CREATE)("create %s allows the reader and the sender", async (field) => {
    expect(await reason(check("calendar_create_event", { ...EVENT, [field]: `${READER}, ${SENDER}` }))).toBe("ok");
  });

  it.each(ATTENDEE_FIELDS_CREATE)("create %s refuses a stranger, naming the field", async (field) => {
    expect(await reason(check("calendar_create_event", { ...EVENT, [field]: `${READER}, ${STRANGER}` }))).toBe(
      `send refused: ${field} holds an address that is not the reader or sender mailbox`
    );
  });

  it.each(ATTENDEE_FIELDS_UPDATE)("update %s allows the sender and refuses a stranger", async (field) => {
    expect(await reason(check("calendar_update_event", { event_id: OWN, [field]: SENDER }))).toBe("ok");
    expect(await reason(check("calendar_update_event", { event_id: OWN, [field]: STRANGER }))).toBe(
      `send refused: ${field} holds an address that is not the reader or sender mailbox`
    );
  });

  it.each(ATTENDEE_FIELDS_UPDATE)("update %s in an array shape and with a quoted comma is read the same way", async (field) => {
    expect(await reason(check("calendar_update_event", { event_id: OWN, [field]: [READER, STRANGER] }))).toMatch(/not the reader or sender/);
    expect(await reason(check("calendar_update_event", { event_id: OWN, [field]: [{ email: `${READER}, ${STRANGER}` }] }))).toMatch(
      /not the reader or sender/
    );
    expect(await reason(check("calendar_update_event", { event_id: OWN, [field]: `"Doe, ${STRANGER}" <${READER}>` }))).toBe(
      `send refused: ${field} could not be parsed`
    );
  });

  it("the sender is calendar-only: gmail_send still reaches the reader alone", async () => {
    const verdict = await checkSend(
      "gws-mcp__gmail_send",
      { to: SENDER, subject: "[smoke] x", body: "b" },
      { readerEmail: READER, senderEmail: SENDER, lookups: lookups() }
    );
    expect(verdict.ok).toBe(false);
  });
});

describe("rule 2: an argument the guard has no rule for is refused", () => {
  it.each(["calendar_create_event", "calendar_update_event", "calendar_delete_event", "calendar_respond_to_event"])(
    "%s refuses an unknown argument by name",
    async (name) => {
      const args = name === "calendar_create_event" ? { ...EVENT, guests: STRANGER } : { event_id: OWN, guests: STRANGER };
      expect(await reason(check(name, args))).toBe(
        `send refused: ${name} carries guests, which the guard has no rule for`
      );
    }
  );

  it("account, which the runner injects, is not unknown", async () => {
    expect(await reason(check("calendar_create_event", { ...EVENT, account: SENDER }))).toBe("ok");
  });

  describe("the guard knows every argument the plugin serves, so no valid call is refused for want of a rule", () => {
    let calendarTools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
    beforeAll(async () => {
      const REPO_ROOT = path.resolve(__dirname, "../../../../..");
      // Imported by a computed URL, so the gateway's typecheck does not follow into the plugin.
      const mod = await import(/* @vite-ignore */ pathToFileURL(path.join(REPO_ROOT, "plugins/gws-mcp/src/tools/calendar.ts")).href);
      calendarTools = mod.calendarTools;
    });

    it.each(Object.keys(CALENDAR_ARGUMENTS))("%s", (name) => {
      const tool = calendarTools.find((t) => t.name === name)!;
      expect(Object.keys(tool.inputSchema.properties).sort()).toEqual([...CALENDAR_ARGUMENTS[name]].filter((a) => a !== "account").sort());
    });
  });
});

describe("rule 4: update and delete reach only an event this run created, or an occurrence of one", () => {
  it.each(["calendar_update_event", "calendar_delete_event"])("%s allows the run's event and its occurrences", async (name) => {
    expect(await reason(check(name, { event_id: OWN }))).toBe("ok");
    expect(await reason(check(name, { event_id: `${OWN}_20281204T180000Z` }))).toBe("ok");
    expect(await reason(check(name, { event_id: `${OWN}_20281204` }))).toBe("ok");
  });

  it.each(["calendar_update_event", "calendar_delete_event"])("%s refuses any other id, and a look-alike", async (name) => {
    for (const event_id of ["standingFixture123", `${OWN}x`, `${OWN}_garbage`, `x${OWN}`, "", ` ${OWN}`]) {
      expect(await reason(check(name, { event_id })), event_id).toBe(
        `send refused: ${name} may reach only an event this run created, or an occurrence of one`
      );
    }
  });

  /* PR 2: this_and_following on a delete patches the SERIES of the
   * occurrence it names, so the id must be an occurrence (never the series
   * id itself) of a series this run created. */
  describe("this_and_following", () => {
    const REFUSED = "send refused: calendar_delete_event with this_and_following may reach only an occurrence of a series this run created";

    it("allows an occurrence of the run's own series, timed or all-day", async () => {
      expect(await reason(check("calendar_delete_event", { event_id: `${OWN}_20281204T180000Z`, this_and_following: true }))).toBe("ok");
      expect(await reason(check("calendar_delete_event", { event_id: `${OWN}_20281204`, this_and_following: true }))).toBe("ok");
    });

    it("refuses the run's own series id, any other id, and a look-alike occurrence", async () => {
      for (const event_id of [OWN, `standingFixture123_20281204T180000Z`, `${OWN}x_20281204T180000Z`, `${OWN}_garbage`, ""]) {
        expect(await reason(check("calendar_delete_event", { event_id, this_and_following: true })), event_id).toBe(REFUSED);
      }
    });

    it("refuses with no record of the run's events", async () => {
      expect(await reason(check("calendar_delete_event", { event_id: `${OWN}_20281204T180000Z`, this_and_following: true }, null))).toBe(
        REFUSED
      );
    });

    it("refuses a value it cannot read as a boolean, and reads false as the plain delete", async () => {
      for (const this_and_following of ["true", 1, null, {}]) {
        expect(await reason(check("calendar_delete_event", { event_id: `${OWN}_20281204T180000Z`, this_and_following })), String(this_and_following)).toBe(
          "send refused: this_and_following must be true or false"
        );
      }
      expect(await reason(check("calendar_delete_event", { event_id: OWN, this_and_following: false }))).toBe("ok");
    });

    it("still needs send_updates none", async () => {
      const verdict = await checkSend(
        "gws-mcp__calendar_delete_event",
        { event_id: `${OWN}_20281204T180000Z`, this_and_following: true },
        { readerEmail: READER, senderEmail: SENDER, lookups: lookups(), calendar: scope() }
      );
      expect((verdict as { reason?: string }).reason).toContain("send_updates none");
    });

    it("is not an argument the update tool takes", async () => {
      expect(await reason(check("calendar_update_event", { event_id: `${OWN}_20281204T180000Z`, this_and_following: true }))).toBe(
        "send refused: calendar_update_event carries this_and_following, which the guard has no rule for"
      );
    });
  });

  it("with no record of the run's events, every update and delete is refused", async () => {
    expect((await check("calendar_delete_event", { event_id: OWN }, null)).ok).toBe(false);
  });

  it("a create's answer is recorded by its id, and nothing else is", () => {
    const created = newCalendarCreated();
    recordCalendarCreated(created, "gws-mcp__calendar_create_event", JSON.stringify({ id: "a1b2c3d4e5", summary: "x" }));
    recordCalendarCreated(created, "gws-mcp__calendar_update_event", JSON.stringify({ id: "updated1" }));
    recordCalendarCreated(created, "gws-mcp__calendar_create_event", "not json");
    recordCalendarCreated(created, "gws-mcp__calendar_create_event", JSON.stringify({ id: "has space" }));
    expect([...created]).toEqual(["a1b2c3d4e5"]);
  });
});

describe("rule 5: attachments name only the doc fixture", () => {
  it.each([
    ["its id", DOC],
    ["its Docs link", `https://docs.google.com/document/d/${DOC}/edit`],
    ["a Drive open link", `https://drive.google.com/open?id=${DOC}`],
  ])("allows %s", async (_label, ref) => {
    expect(await reason(check("calendar_create_event", { ...EVENT, attachments: [ref] }))).toBe("ok");
    expect(await reason(check("calendar_update_event", { event_id: OWN, add_attachments: [ref] }))).toBe("ok");
  });

  it.each([
    ["another file", ["1SomeOtherFileSomeOtherFileSomeOther0"]],
    ["another file beside the fixture", [DOC, "1SomeOtherFileSomeOtherFileSomeOther0"]],
    ["a link off Drive carrying the id", [`https://example.com/d/${DOC}`]],
    ["a value that is not a list", DOC],
  ])("refuses %s", async (_label, attachments) => {
    expect(await reason(check("calendar_create_event", { ...EVENT, attachments }))).toBe(
      "send refused: attachments may name only the doc fixture"
    );
    expect(await reason(check("calendar_update_event", { event_id: OWN, add_attachments: attachments }))).toBe(
      "send refused: add_attachments may name only the doc fixture"
    );
  });

  it("allows the one made-up id that names no file, so a refusal can be shown, and no other", async () => {
    expect(await reason(check("calendar_create_event", { ...EVENT, attachments: [MISSING_DRIVE_FILE] }))).toBe("ok");
    expect((await check("calendar_create_event", { ...EVENT, attachments: ["1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab"] })).ok).toBe(false);
  });

  it("reads a list sent as a JSON string, which the plugin unwraps", async () => {
    expect(await reason(check("calendar_create_event", { ...EVENT, attachments: JSON.stringify([DOC]) }))).toBe("ok");
    expect((await check("calendar_create_event", { ...EVENT, attachments: JSON.stringify(["1SomeOtherFileSomeOtherFileSomeOther0"]) })).ok).toBe(false);
  });

  it("with no doc fixture configured, any attachment is refused", async () => {
    expect((await check("calendar_create_event", { ...EVENT, attachments: [DOC] }, { created: newCalendarCreated(), doc: null })).ok).toBe(false);
  });
});

describe("rule 6: no email reminders", () => {
  it("allows popup reminders and refuses an email one, in either shape", async () => {
    expect(await reason(check("calendar_create_event", { ...EVENT, reminders: [{ method: "popup", minutes: 10 }] }))).toBe("ok");
    for (const reminders of [[{ method: "popup", minutes: 10 }, { method: "email", minutes: 5 }], JSON.stringify([{ method: "email", minutes: 5 }])]) {
      expect(await reason(check("calendar_update_event", { event_id: OWN, reminders }))).toBe(
        "send refused: an email reminder would mail the runner's account"
      );
    }
  });

  it("refuses reminders it cannot read", async () => {
    expect((await check("calendar_create_event", { ...EVENT, reminders: "soon" })).ok).toBe(false);
    expect((await check("calendar_create_event", { ...EVENT, reminders: [{ method: "EMAIL ", minutes: 1 }] })).ok).toBe(false);
  });
});

describe("rule 3: send_updates none is still required on every path", () => {
  it.each([
    ["an add", "calendar_update_event", { event_id: OWN, add_attendees: READER }],
    ["a Meet link", "calendar_update_event", { event_id: OWN, add_meet: true }],
    ["an all-day create", "calendar_create_event", EVENT],
  ])("%s without it is refused", async (_label, name, args) => {
    const verdict = await checkSend(`gws-mcp__${name}`, args as Record<string, unknown>, {
      readerEmail: READER,
      senderEmail: SENDER,
      lookups: lookups(),
      calendar: scope(),
    });
    expect((verdict as { reason?: string }).reason).toContain("send_updates none");
  });
});

describe("through the runner's dispatch (rule 4 end to end)", () => {
  const fixtures = parseFixtureMap(JSON.stringify({ accounts: { sender: SENDER, reader: READER }, fixtures: { doc: DOC } }));

  it("an update or delete reaches only an event a create in this run answered with", async () => {
    const callTool = vi.fn(async (name: string) => ({
      content: [{ type: "text", text: JSON.stringify(name.endsWith("calendar_create_event") ? { id: OWN } : {}) }],
    }));
    const client = { listTools: vi.fn(), callTool, close: vi.fn() };
    const calendarCreated = newCalendarCreated();
    const parts = makeContextParts({ client, fixtures, called: [], runStamp: "a1b2c3d4", calendarCreated });

    await expect(parts.call("gws-mcp__calendar_delete_event", { event_id: OWN, send_updates: "none" }, { as: "sender" })).rejects.toThrow(
      /send refused/
    );
    expect(callTool).not.toHaveBeenCalled();

    await parts.call("gws-mcp__calendar_create_event", { ...EVENT, attachments: [DOC], send_updates: "none" }, { as: "sender" });
    await parts.call("gws-mcp__calendar_delete_event", { event_id: `${OWN}_20281201`, send_updates: "none" }, { as: "sender" });
    await parts.call("gws-mcp__calendar_delete_event", { event_id: OWN, send_updates: "none" }, { as: "sender" });
    expect(callTool).toHaveBeenCalledTimes(3);

    await expect(
      parts.call("gws-mcp__calendar_delete_event", { event_id: "standingfixture1", send_updates: "none" }, { as: "sender" })
    ).rejects.toThrow(/send refused/);
    expect(callTool).toHaveBeenCalledTimes(3);
  });
});
