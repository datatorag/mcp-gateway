import { describe, expect, it } from "vitest";

import { DELETE_FOLDER_NOTE, OUTWARD_RULES } from "@/gateway/outward-targets";
import { recipientLines } from "./approval-recipients";
import { summarizeArgs } from "./playground-presentation";

/* The approval card's summary is one line of the arguments cut at 160
 * characters, which can end before a recipient does. These lines are the
 * arguments that name who a call reaches, whole, so the person approving a
 * send reads every address it goes to. */

const SEND = "gws-mcp__gmail_send";
const EVENT = "gws-mcp__calendar_create_event";
const SHARE = "gws-mcp__drive_share_file";

describe("who an approval card says a call reaches", () => {
  it("names every recipient of a send: to, cc, and bcc, each whole", () => {
    expect(
      recipientLines(SEND, {
        to: "Ana <ana@example.com>, ben@example.test",
        cc: "cal@example.com",
        bcc: "dee@example.test",
        subject: "Hello",
        body: "A note.",
      })
    ).toEqual([
      { field: "to", value: "Ana <ana@example.com>, ben@example.test" },
      { field: "cc", value: "cal@example.com" },
      { field: "bcc", value: "dee@example.test" },
    ]);
  });

  it("shows a recipient the one-line summary cuts off", () => {
    const many = Array.from({ length: 30 }, (_, i) => `person-${i}@example.test`).join(", ");
    const input = { subject: "Quarterly numbers", body: "x".repeat(200), to: "me@example.com", bcc: many };
    // The summary ends long before the hidden copies.
    expect(summarizeArgs(input)).not.toContain("person-0@example.test");
    const lines = recipientLines(SEND, input);
    expect(lines).toEqual([
      { field: "to", value: "me@example.com" },
      { field: "bcc", value: many },
    ]);
    expect(lines[1]!.value).toContain("person-29@example.test");
  });

  it("names a calendar event's guests", () => {
    expect(
      recipientLines(EVENT, {
        summary: "Planning",
        start: "2026-01-05T10:00:00",
        end: "2026-01-05T11:00:00",
        attendees: "ana@example.com, ben@example.test",
        optional_attendees: "cal@example.com",
      })
    ).toEqual([
      { field: "attendees", value: "ana@example.com, ben@example.test" },
      { field: "optional_attendees", value: "cal@example.com" },
    ]);
  });

  it("names who a file is shared with", () => {
    expect(recipientLines(SHARE, { file_id: "file-1", email: "ana@example.com", role: "reader" })).toEqual([
      { field: "email", value: "ana@example.com" },
    ]);
  });

  it("follows the order the tool's rule lists its fields in, not the order of the arguments", () => {
    const reply = recipientLines("gws-mcp__gmail_reply", {
      bcc: "dee@example.test",
      to: "ana@example.com",
      message_id: "m-1",
      expected_to: "ana@example.com",
    });
    expect(reply.map((line) => line.field)).toEqual(["expected_to", "to", "bcc"]);
  });

  it("writes a list one entry after another, and anything that is not text as it was given", () => {
    expect(recipientLines("brevo-mcp__campaign_send_test", { campaign_id: 7, emails: ["ana@example.com", "ben@example.test"] })).toEqual([
      { field: "emails", value: "ana@example.com, ben@example.test" },
    ]);
    expect(
      recipientLines("brevo-mcp__email_send", { template_id: 3, to: [{ email: "ana@example.com", name: "Ana" }, { email: "ben@example.test" }] })
    ).toEqual([{ field: "to", value: '{"email":"ana@example.com","name":"Ana"}, {"email":"ben@example.test"}' }]);
    // A field in a shape nobody expects is still shown, never dropped.
    expect(recipientLines(SEND, { to: { address: "ana@example.com" }, cc: 7, bcc: true })).toEqual([
      { field: "to", value: '{"address":"ana@example.com"}' },
      { field: "cc", value: "7" },
      { field: "bcc", value: "true" },
    ]);
  });

  it("leaves out a field that names nobody", () => {
    expect(recipientLines(SEND, { to: "ana@example.com", cc: "", bcc: null, subject: "s", body: "b" })).toEqual([
      { field: "to", value: "ana@example.com" },
    ]);
    expect(recipientLines(SEND, { to: "   ", cc: [], subject: "s", body: "b" })).toEqual([]);
    expect(recipientLines(SEND, { subject: "s", body: "b" })).toEqual([]);
  });

  it("adds nothing for a tool whose rule lists no target field", () => {
    const args = { to: "ana@example.com", email: "ana@example.com", attendees: "ana@example.com" };
    // The user's own work, a tool that always reaches others, a read, a
    // built-in, and a name nobody has classed.
    for (const name of ["gws-mcp__docs_create", "atlassian-mcp__jira_add_comment", "gws-mcp__gmail_search", "echo", "gws-mcp__totally_new_tool", "gmail_send", "toString", "__proto__"]) {
      expect(recipientLines(name, args), name).toEqual([]);
    }
  });

  it("adds nothing for a reply that states no recipients: who it reaches is not in its arguments", () => {
    expect(recipientLines("gws-mcp__gmail_reply", { message_id: "m-1", body: "Thanks.", reply_all: true })).toEqual([]);
  });

  it("reads only the call's own arguments, and nothing from arguments that are not an object", () => {
    const inherited = Object.create({ to: "ana@example.com" }) as Record<string, unknown>;
    expect(recipientLines(SEND, inherited)).toEqual([]);
    for (const input of [undefined, null, "to: ana@example.com", 7, ["ana@example.com"]]) {
      expect(recipientLines(SEND, input)).toEqual([]);
    }
  });

  it("hands the value on as text, markup and all, for the card to show as text", () => {
    const markup = '<img src=x onerror="alert(1)"> <b>ana@example.com</b>';
    expect(recipientLines(SEND, { to: markup })).toEqual([{ field: "to", value: markup }]);
    for (const line of recipientLines(SEND, { to: ["a@example.com"], cc: { x: 1 }, bcc: 5 })) {
      expect(typeof line.value).toBe("string");
    }
  });

  /* Some calls reach other people through an argument that names no address:
   * a room, a calendar that is not the user's own, a comment posted with a
   * link, a list a contact joins, the request a generic call sends. The
   * tool's rule reads those arguments to decide, so the card shows them. */
  describe("the arguments a call's reach depends on, beside its recipients", () => {
    it("shows a calendar event's calendar and rooms, after its guests", () => {
      expect(
        recipientLines(EVENT, {
          summary: "Planning",
          start: "2026-01-05T10:00:00",
          end: "2026-01-05T11:00:00",
          rooms: "room-4a@example.test, room-4b@example.test",
          attendees: "ana@example.com",
          calendar_id: "team-calendar@example.test",
        })
      ).toEqual([
        { field: "attendees", value: "ana@example.com" },
        { field: "calendar_id", value: "team-calendar@example.test" },
        { field: "rooms", value: "room-4a@example.test, room-4b@example.test" },
      ]);
      // An event with neither, on nobody's calendar but the user's, adds nothing.
      expect(recipientLines(EVENT, { summary: "Focus time", start: "2026-01-05", end: "2026-01-06", rooms: "" })).toEqual([]);
    });

    it("shows the comment a link posts, whole", () => {
      const comment = `Blocked on this. ${"Details. ".repeat(40)}Ask ana@example.com.`;
      const input = { issue_key: "OPS-12", other_issue_key: "OPS-9", link_type: "blocks", comment };
      expect(summarizeArgs(input)).not.toContain("ana@example.com");
      expect(recipientLines("atlassian-mcp__jira_link_issues", input)).toEqual([{ field: "comment", value: comment }]);
      expect(recipientLines("atlassian-mcp__jira_link_issues", { issue_key: "OPS-12", other_issue_key: "OPS-9", link_type: "blocks" })).toEqual([]);
    });

    it("shows the lists a new contact is put on", () => {
      const contact = { email: "ana@example.com", attributes: { FIRSTNAME: "Ana" } };
      expect(recipientLines("brevo-mcp__contact_create", { ...contact, list_ids: [3, 14] })).toEqual([{ field: "list_ids", value: "3, 14" }]);
      // The contact's own address is who the contact is, not who the call reaches.
      expect(recipientLines("brevo-mcp__contact_create", contact)).toEqual([]);
      expect(recipientLines("brevo-mcp__contact_create", { ...contact, list_ids: [] })).toEqual([]);
    });

    it("shows the lists a change puts a contact on", () => {
      const change = { identifier: "ana@example.com", unlink_list_ids: [2] };
      expect(recipientLines("brevo-mcp__contact_update", { ...change, list_ids: [3] })).toEqual([{ field: "list_ids", value: "3" }]);
      expect(recipientLines("brevo-mcp__contact_update", change)).toEqual([]);
    });

    it("shows which request a generic Google call sends: service, resource, and method", () => {
      expect(
        recipientLines("gws-mcp__gws_run", {
          method: "send",
          params: { userId: "me" },
          service: "gmail",
          json_body: { raw: "x".repeat(300) },
          resource: "users.messages",
        })
      ).toEqual([
        { field: "service", value: "gmail" },
        { field: "resource", value: "users.messages" },
        { field: "method", value: "send" },
      ]);
    });

    it("shows a value in a shape nobody expects as it was given, never dropping it", () => {
      expect(recipientLines(EVENT, { summary: "Planning", rooms: ["room-4a@example.test"], calendar_id: { id: "x" } })).toEqual([
        { field: "calendar_id", value: '{"id":"x"}' },
        { field: "rooms", value: "room-4a@example.test" },
      ]);
      const markup = '<img src=x onerror="alert(1)">';
      expect(recipientLines("atlassian-mcp__jira_link_issues", { comment: markup })).toEqual([{ field: "comment", value: markup }]);
    });

    it("covers every argument every rule's conditions read, each once, after the rule's targets", () => {
      const withConditions = Object.entries(OUTWARD_RULES).filter(([, rule]) => rule.kind === "own-address" && (rule.when ?? []).length > 0);
      expect(withConditions.map(([name]) => name).sort()).toEqual([
        "atlassian-mcp__jira_add_worklog",
        "atlassian-mcp__jira_link_issues",
        "brevo-mcp__contact_create",
        "brevo-mcp__contact_update",
        "gws-mcp__calendar_create_event",
        "gws-mcp__gws_run",
      ]);
      for (const [name, rule] of withConditions) {
        if (rule.kind !== "own-address") continue;
        const fields = [...rule.targets.map((target) => target.field), ...(rule.when ?? []).flatMap((condition) => condition.reads)];
        const input = Object.fromEntries(fields.map((field) => [field, `value of ${field}`]));
        expect(recipientLines(name, input), name).toEqual(fields.map((field) => ({ field, value: `value of ${field}` })));
      }
    });

    it("adds nothing for a tool that always reaches others: its reach is not in its arguments", () => {
      const args = { comment: "Noted.", rooms: "room-4a@example.test", calendar_id: "team@example.test", list_ids: [3], method: "send" };
      for (const name of ["atlassian-mcp__jira_add_comment", "brevo-mcp__list_members_update", "brevo-mcp__campaign_update", "gws-mcp__calendar_update_event", "gws-mcp__docs_create"]) {
        expect(recipientLines(name, args), name).toEqual([]);
      }
    });
  });

  /* Deleting a file or folder for good cannot be undone by the user, so it
   * always needs a person, and the approval is about which item. Its rule
   * names the two arguments that say so, and the card shows each whole. The
   * arguments do not say whether the id is a folder's, and the card is built
   * before anything asks Drive, so the card always carries one fixed line
   * that says what a folder takes with it. */
  describe("the arguments an approval is about, for a tool that always needs a person", () => {
    const DELETE = "gws-mcp__drive_delete_trashed_file";
    const NOTE = { field: "note", value: DELETE_FOLDER_NOTE };

    it("the fixed line says a folder goes with what is inside it, and limits what is left behind to outside a shared drive", () => {
      expect(DELETE_FOLDER_NOTE).toBe(
        "If this is a folder, what is inside it is deleted with it. Outside a shared drive, items in it that someone else owns are not deleted."
      );
      // The only thing said to survive is said of one place, never of every folder.
      const [, survives] = DELETE_FOLDER_NOTE.split(". ");
      expect(survives).toMatch(/^Outside a shared drive, /);
    });

    it("shows the item's id and the name the caller expects, each whole, in the rule's order, then the fixed line", () => {
      expect(recipientLines(DELETE, { expected_name: "Fixture plan.txt", file_id: "fake-file-id-0123456789" })).toEqual([
        { field: "file_id", value: "fake-file-id-0123456789" },
        { field: "expected_name", value: "Fixture plan.txt" },
        NOTE,
      ]);
    });

    it("shows a name the one-line summary cuts off", () => {
      const name = `Fixture ${"long ".repeat(60)}name.txt`;
      const input = { file_id: "fake-file-id-0123456789", expected_name: name };
      expect(summarizeArgs(input)).not.toContain("name.txt");
      expect(recipientLines(DELETE, input)).toEqual([
        { field: "file_id", value: "fake-file-id-0123456789" },
        { field: "expected_name", value: name },
        NOTE,
      ]);
    });

    it("shows nothing else the call carries, and hands a value on as text", () => {
      const markup = '<img src=x onerror="alert(1)">';
      expect(recipientLines(DELETE, { file_id: "fake-file-id", expected_name: markup, account: "ada@example.com" })).toEqual([
        { field: "file_id", value: "fake-file-id" },
        { field: "expected_name", value: markup },
        NOTE,
      ]);
      expect(recipientLines(DELETE, { file_id: 7 })).toEqual([{ field: "file_id", value: "7" }, NOTE]);
    });

    it("carries the fixed line whatever the arguments are, since no argument says whether the id is a folder's", () => {
      for (const input of [{}, "fake-file-id", null, undefined, ["fake-file-id"], { note: "It is only a file." }, { kind: "file", is_folder: false }]) {
        expect(recipientLines(DELETE, input), JSON.stringify(input)).toEqual([NOTE]);
      }
      // An argument cannot stand in for the line or change its words.
      const lines = recipientLines(DELETE, { file_id: "fake-file-id", expected_name: "Fixture plan.txt", note: "It is only a file." });
      expect(lines.filter((line) => line.field === "note")).toEqual([NOTE]);
    });

    it("is the only tool whose rule shows arguments or a fixed line: the others' reach is not in theirs", () => {
      const showing = Object.entries(OUTWARD_RULES).filter(
        ([, rule]) => (rule.kind === "always" || rule.kind === "never") && (rule.shows !== undefined || rule.note !== undefined)
      );
      expect(showing.map(([name]) => name)).toEqual([DELETE]);
      // A skill run never makes this call. An ordinary conversation asks about it, and its card keeps the three lines.
      expect(OUTWARD_RULES[DELETE]!.kind).toBe("never");
      expect(recipientLines(DELETE, { file_id: "fake-file-id", expected_name: "Fixture plan.txt" }).map((line) => line.field)).toEqual([
        "file_id",
        "expected_name",
        "note",
      ]);
      // Moving the same item to the Trash is the user's own work, and adds nothing.
      expect(recipientLines("gws-mcp__drive_trash_file", { file_id: "fake-file-id" })).toEqual([]);
    });
  });

  it("covers every tool whose rule lists target fields", () => {
    const withTargets = Object.entries(OUTWARD_RULES).filter(([, rule]) => rule.kind === "own-address" && rule.targets.length > 0);
    expect(withTargets.length).toBeGreaterThan(5);
    for (const [name, rule] of withTargets) {
      if (rule.kind !== "own-address") continue;
      const input = Object.fromEntries(rule.targets.map((target) => [target.field, `${target.field}@example.com`]));
      expect(recipientLines(name, input), name).toEqual(
        rule.targets.map((target) => ({ field: target.field, value: `${target.field}@example.com` }))
      );
    }
  });
});
