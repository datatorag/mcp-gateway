import { describe, expect, it } from "vitest";
import { BUILT_IN_TOOLS } from "@/gateway/mcp-server";
import { OUTWARD_RULES } from "@/gateway/outward-targets";
import { REGISTRY_CLASSIFICATION } from "@/gateway/playground/registry-snapshot";
import { requireApprovalFor } from "./client";
import { ownAddresses } from "@/gateway/outward-targets";
import { skillRunApproval, skillRunNeedsPerson, skillRunNeverRuns } from "./skill-run-gate";

/* SCRUM-223 / SCRUM-225: by its name alone no tool asks in a skill run.
 * Consent for work on the user's own data is the Run click or the schedule
 * save. Which CALLS need a person is decided per call, from the arguments,
 * by `skillRunNeedsPerson` below. */
describe("skillRunApproval: no tool asks by name alone in a skill run", () => {
  it("clears the by-name approval requirement for every tool, writes included", () => {
    for (const name of [
      "gmail_mark_read",
      "tasks_create",
      "docs_create",
      "gmail_send",
      "gmail_forward",
      "calendar_delete_event",
      "some_unknown_tool",
    ]) {
      expect(skillRunApproval(name), name).toBe(false);
    }
  });
});

/* The rule for which calls of a skill run need a person. Every case is a
 * call as the tool's own schema allows it to be written, or a call the
 * schema does not allow, named as such. The addresses are invented. */

const ME = "ada@example.com";
const ALSO_ME = "ada.work@example.test";
const OTHER = "grace@example.com";
const OWN = ownAddresses([ME, ALSO_ME], ME);

const needsPerson = (name: string, input: unknown) => skillRunNeedsPerson(name, input, OWN);
const namesOf = (kind: string) =>
  Object.entries(OUTWARD_RULES)
    .filter(([, rule]) => rule.kind === kind)
    .map(([name]) => name);
const registry = (kind: "read" | "write") => REGISTRY_CLASSIFICATION.filter(([, k]) => k === kind).map(([name]) => name);
const builtins = (approval: "read" | "write") => BUILT_IN_TOOLS.filter((t) => t.approval === approval).map((t) => t.definition.name);

/** Inputs that are not the object of arguments a tool call carries. */
const NOT_ARGUMENTS: unknown[] = [undefined, null, "to=ada@example.com", 7, true, [{ to: ME }]];

describe("a read never needs a person", () => {
  it.each(registry("read"))("%s", (name) => {
    expect(needsPerson(name, { query: "from:grace@example.com" })).toBe(false);
    for (const input of NOT_ARGUMENTS) expect(needsPerson(name, input)).toBe(false);
  });

  it.each(builtins("read"))("the gateway's own %s", (name) => {
    expect(needsPerson(name, {})).toBe(false);
  });
});

describe("a write the rule does not know needs a person", () => {
  it.each(builtins("write"))("the gateway's own %s, which a skill run is never offered", (name) => {
    expect(needsPerson(name, {})).toBe(true);
    expect(needsPerson(name, { to: ME })).toBe(true);
  });

  it.each([
    "gws-mcp__gmail_send_later",
    "gws-mcp__calendar_frobnicate",
    "gws-mcp__drive_delete_trashed_file",
    "linear-mcp__issue_create",
    "exec",
    "some_unknown_tool",
  ])("%s, a write tool with no entry in the table", (name) => {
    expect(needsPerson(name, { to: ME, email: ME, attendees: ME })).toBe(true);
    expect(needsPerson(name, {})).toBe(true);
  });

  it.each(["other-mcp__gmail_send", "slack-mcp__gmail_send", "gmail_send", "gws-mcp__gws-mcp__gmail_send"])(
    "%s does not get the rule of gws-mcp's gmail_send, whose name it shares",
    (name) => {
      const toMyself = { to: ME, subject: "Weekly digest", body: "Three things." };
      expect(needsPerson("gws-mcp__gmail_send", toMyself)).toBe(false);
      expect(needsPerson(name, toMyself)).toBe(true);
    }
  );
});

describe("work on the user's own things never needs a person", () => {
  it.each(namesOf("own-work"))("%s", (name) => {
    expect(needsPerson(name, { to: OTHER, email: OTHER, attendees: OTHER, comment: "see this" })).toBe(false);
    for (const input of NOT_ARGUMENTS) expect(needsPerson(name, input)).toBe(false);
  });

  it("a draft addressed to someone else is not a send", () => {
    expect(needsPerson("gws-mcp__gmail_create_draft", { to: OTHER, subject: "Proposal", body: "Draft." })).toBe(false);
    expect(needsPerson("gws-mcp__gmail_update_draft", { draft_id: "r-7781", cc: OTHER })).toBe(false);
  });
});

describe("a call that reaches other people whatever it says always needs a person", () => {
  it.each(namesOf("always"))("%s, even when its arguments name only the user", (name) => {
    expect(needsPerson(name, { to: ME, email: ME, attendees: ME, expected_user_email: ME })).toBe(true);
    expect(needsPerson(name, {})).toBe(true);
    for (const input of NOT_ARGUMENTS) expect(needsPerson(name, input)).toBe(true);
  });

  it.each([
    ["sending a stored draft, whose recipients are not in the call", "gws-mcp__gmail_send_draft", { draft_id: "r-7781" }],
    ["changing an event, whose guests are not in the call", "gws-mcp__calendar_update_event", { event_id: "ev1", summary: "Moved" }],
    ["cancelling an event", "gws-mcp__calendar_delete_event", { event_id: "ev1", send_updates: "none" }],
    ["answering an invitation, which goes to its organizer", "gws-mcp__calendar_respond_to_event", { event_id: "ev1", response: "accepted" }],
    ["posting to a Slack channel", "slack-mcp__slack_message_post", { channel: "C0123ABCD", text: "Done.", expected_channel_name: "ops" }],
    ["editing a Slack message", "slack-mcp__slack_message_update", { channel: "C0123ABCD", ts: "1.2", text: "Done.", expected_channel_name: "ops" }],
    ["reacting in Slack", "slack-mcp__slack_reactions_add", { channel: "C0123ABCD", ts: "1.2", name: "eyes" }],
    ["commenting on a Jira issue", "atlassian-mcp__jira_add_comment", { issue_key: "OPS-12", comment: "Looking." }],
    ["editing a Jira comment", "atlassian-mcp__jira_edit_comment", { issue_key: "OPS-12", comment_id: "10001", comment: "Looked." }],
    ["commenting on a Confluence page", "atlassian-mcp__confluence_add_comment", { page_id: "65537", body: "Noted." }],
    ["commenting in Notion", "notion-mcp__notion_create_comment", { page_id: "1f0c1a2b3c4d5e6f7a8b9c0d1e2f3a4b", text: "Noted." }],
    ["editing a Notion comment", "notion-mcp__notion_update_comment", { comment_id: "2a1d2b3c4d5e6f7a8b9c0d1e2f3a4b5c", text: "Noted, thanks." }],
    ["sending a Brevo campaign to its lists", "brevo-mcp__campaign_send", { campaign_id: 12 }],
  ])("%s", (_label, name, input) => {
    expect(needsPerson(name, input)).toBe(true);
  });
});

/* A call a skill run never makes. In a skill run the user's own work, a
 * rename or a move to the Trash among it, shows no card, so a card on a
 * later delete would carry a name the run itself may have set. The table
 * classes such a tool `never`, and the tool's name alone decides. */
describe("a call a skill run never makes", () => {
  const DELETE = "gws-mcp__drive_delete_trashed_file";

  it("is exactly what the table classes never, by name alone", () => {
    expect(namesOf("never")).toEqual([DELETE]);
    for (const name of namesOf("never")) expect(skillRunNeverRuns(name), name).toBe(true);
    for (const kind of ["own-work", "own-address", "always"]) {
      for (const name of namesOf(kind)) expect(skillRunNeverRuns(name), name).toBe(false);
    }
  });

  it("is no read, no built-in, no unknown name, and no tool of the same name elsewhere", () => {
    for (const name of [...registry("read"), ...builtins("read"), ...builtins("write")]) expect(skillRunNeverRuns(name), name).toBe(false);
    for (const name of ["gws-mcp__totally_new_tool", "drive_delete_trashed_file", "other-mcp__drive_delete_trashed_file", "constructor", "__proto__"]) {
      expect(skillRunNeverRuns(name), name).toBe(false);
    }
  });

  it("is also the raw Google call, when its arguments name a method that destroys for good, in any service, and only then", () => {
    const RAW = "gws-mcp__gws_run";
    for (const [service, resource, method] of [
      ["drive", "files", "delete"],
      ["drive", "files", "emptyTrash"],
      ["drive", "drives", "delete"],
      ["drive", "revisions", "delete"],
      ["drive", "comments", "delete"],
      ["gmail", "users.messages", "delete"],
      ["gmail", "users.messages", "batchDelete"],
      ["gmail", "users.drafts", "delete"],
      ["calendar", "events", "delete"],
      ["calendar", "calendars", "clear"],
      ["people", "people", "deleteContact"],
      ["tasks", "tasks", "delete"],
    ]) {
      const args = { service, resource, method };
      expect(skillRunNeverRuns(RAW, args), `${service} ${resource}.${method}`).toBe(true);
      // And it is no call the run makes on its own.
      expect(needsPerson(RAW, args), `${service} ${resource}.${method}`).toBe(true);
    }
    // By its name alone the raw call is not one: its arguments decide.
    expect(skillRunNeverRuns(RAW)).toBe(false);
    for (const args of [
      { service: "drive", resource: "files", method: "get" },
      { service: "drive", resource: "files", method: "update" },
      { service: "gmail", resource: "users.messages", method: "trash" },
      { service: "gmail", resource: "users.messages", method: "send" },
      // Matched by name and let off: each ends access that can be given again, or clears what history still holds.
      { service: "drive", resource: "permissions", method: "delete" },
      { service: "gmail", resource: "users.settings.delegates", method: "delete" },
      { service: "calendar", resource: "acl", method: "delete" },
      { service: "sheets", resource: "spreadsheets.values", method: "clear" },
    ]) {
      expect(skillRunNeverRuns(RAW, args), JSON.stringify(args)).toBe(false);
      // Each still needs a person, as any raw call that is not a read does.
      expect(needsPerson(RAW, args), JSON.stringify(args)).toBe(args.method !== "get");
    }
  });

  it("is never a call the run makes on its own either, whatever its arguments say", () => {
    for (const input of [{ file_id: "fake-file-id", expected_name: "Fixture plan.txt" }, {}, null, "fake-file-id"]) {
      expect(needsPerson(DELETE, input), JSON.stringify(input)).toBe(true);
    }
  });
});

describe("gmail_send and gmail_forward: automatic only when to, cc, and bcc name the user alone", () => {
  const send = (fields: Record<string, unknown>) => needsPerson("gws-mcp__gmail_send", { subject: "Weekly digest", body: "Three things.", ...fields });
  const forward = (fields: Record<string, unknown>) => needsPerson("gws-mcp__gmail_forward", { message_id: "18c2f0a1b2c3d4e5", ...fields });

  it.each<[string, Record<string, unknown>, boolean]>([
    ["to the user's own address", { to: ME }, false],
    ["to another of the user's addresses", { to: ALSO_ME }, false],
    ["to both of the user's addresses, with spaces around them", { to: `  ${ME} , ${ALSO_ME}  ` }, false],
    ["to the user, with a display name", { to: `"Ada" <${ME}>` }, false],
    ["to the user, with an unquoted display name", { to: `Ada Lovelace <${ME}>` }, false],
    ["to the user, with a quoted name of two words", { to: `"Ada Lovelace" <${ME}>` }, false],
    ["to the user, with a quoted name holding a comma", { to: `"Lovelace, Ada" <${ME}>` }, true],
    ["to the user, with a quoted name holding an address", { to: `"${OTHER}" <${ME}>` }, true],
    ["to the user, with a quoted name holding the user's own address", { to: `"${ME}" <${ME}>` }, true],
    ["to the user, copied to the user under a quoted name holding an address", { to: ME, cc: `"Ada, ${OTHER}" <${ME}>` }, true],
    ["to the user, written in mixed case", { to: "Ada@Example.COM" }, false],
    ["to the user, copied to the user", { to: ME, cc: ALSO_ME, bcc: ME }, false],
    ["to the user, with empty cc and bcc", { to: ME, cc: "", bcc: "" }, false],
    ["to the user, in a thread, unsigned", { to: ME, thread_id: "18c2f0a1b2c3d4e5", signature: false }, false],
    ["to the user, as one of the user's accounts", { to: ME, account: ALSO_ME }, false],
    ["to someone else", { to: OTHER }, true],
    ["to the user and a second address that is not theirs", { to: `${ME}, ${OTHER}` }, true],
    ["to the user, with only the cc not theirs", { to: ME, cc: OTHER }, true],
    ["to the user, with only the bcc not theirs", { to: ME, bcc: OTHER }, true],
    ["to someone else behind the user's name", { to: `"${ME}" <${OTHER}>` }, true],
    ["to a plus address of the user's, which is not folded", { to: "ada+digest@example.com" }, true],
    ["to a dotted spelling of the user's address, which is not folded", { to: "a.da@example.com" }, true],
    ["to the user's name at another domain", { to: "ada@example.org" }, true],
    ["with no to", {}, true],
    ["with an empty to", { to: "" }, true],
    ["with a to of spaces", { to: "   " }, true],
    ["with an empty to and the user in cc", { to: "", cc: ME }, true],
    ["with to as a list, where the schema says a string", { to: [ME] }, true],
    ["with cc as a list", { to: ME, cc: [ME] }, true],
    ["with to as an object", { to: { email: ME } }, true],
    ["to a group", { to: `Team: ${ME};` }, true],
    ["to undisclosed recipients", { to: "undisclosed-recipients:;" }, true],
    ["with a comment in the list", { to: `${ME} (${OTHER})` }, true],
    ["with another address where a display name goes", { to: `${OTHER} <${ME}>` }, true],
    ["with a quoted local part", { to: `"ada"@example.com` }, true],
    ["with a trailing comma", { to: `${ME},` }, true],
    ["with a second header line in the value", { to: `${ME}\r\nBcc: ${OTHER}` }, true],
    ["with an argument the rule has no reading for", { to: ME, reply_to: OTHER }, true],
  ])("a send %s", (_label, fields, expected) => {
    expect(send(fields)).toBe(expected);
  });

  it.each<[string, Record<string, unknown>, boolean]>([
    ["to the user", { to: ME }, false],
    ["to the user, with a note and without the original's files", { to: ME, body: "For later.", include_original_attachments: false }, false],
    ["to the user, with a display name", { to: `"Ada" <${ME}>` }, false],
    ["to someone else", { to: OTHER }, true],
    ["to the user, copied to someone else", { to: ME, cc: OTHER }, true],
    ["to the user, blind copied to someone else", { to: ME, bcc: OTHER }, true],
    ["with no to", {}, true],
    ["with to as a list", { to: [ME] }, true],
  ])("a forward %s", (_label, fields, expected) => {
    expect(forward(fields)).toBe(expected);
  });
});

describe("gmail_reply: automatic only when expected_to holds the reply to the user alone", () => {
  const reply = (fields: Record<string, unknown>) => needsPerson("gws-mcp__gmail_reply", { message_id: "18c2f0a1b2c3d4e5", body: "Noted.", ...fields });

  it.each<[string, Record<string, unknown>, boolean]>([
    ["with expected_to naming the user", { expected_to: ME }, false],
    ["with expected_to naming two of the user's addresses", { expected_to: `${ME}, ${ALSO_ME}` }, false],
    ["to everyone, with expected_to naming the user", { reply_all: true, expected_to: ME }, false],
    ["with to, cc, and bcc given and all the user's", { expected_to: `${ME}, ${ALSO_ME}`, to: ME, cc: ALSO_ME, bcc: ME }, false],
    ["with an empty cc, which sends no Cc", { expected_to: ME, cc: "" }, false],
    ["without expected_to: the recipients come from the original message", {}, true],
    ["without expected_to, even with to given as the user", { to: ME }, true],
    ["with an empty expected_to", { expected_to: "" }, true],
    ["with expected_to naming someone else", { expected_to: OTHER }, true],
    ["with expected_to naming the user and someone else", { expected_to: `${ME}, ${OTHER}` }, true],
    ["with expected_to the user and a cc that is not", { expected_to: ME, cc: OTHER }, true],
    ["with expected_to the user and a bcc that is not", { expected_to: ME, bcc: OTHER }, true],
    ["with expected_to the user and a to that is not", { expected_to: ME, to: OTHER }, true],
    ["with expected_to as a list", { expected_to: [ME] }, true],
    ["with expected_to holding a group", { expected_to: `Me: ${ME};` }, true],
  ])("a reply %s", (_label, fields, expected) => {
    expect(reply(fields)).toBe(expected);
  });
});

describe("calendar_create_event: automatic only on the primary calendar, with no room, and no guest but the user", () => {
  const create = (fields: Record<string, unknown>) =>
    needsPerson("gws-mcp__calendar_create_event", { summary: "Focus time", start: "2027-03-01T09:00:00", end: "2027-03-01T10:00:00", ...fields });

  it.each<[string, Record<string, unknown>, boolean]>([
    ["with no guests", {}, false],
    ["with no guests, on the calendar named primary", { calendar_id: "primary" }, false],
    ["with no guests, a Meet link, a repeat rule, and reminders", { add_meet: true, time_zone: "America/Los_Angeles", recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"], reminders: [{ method: "popup", minutes: 10 }] }, false],
    ["with the user's other address as the only guest", { attendees: ALSO_ME }, false],
    ["with both of the user's addresses as guests and optional guests", { attendees: `${ME}, ${ALSO_ME}`, optional_attendees: ME }, false],
    ["with empty guest fields", { attendees: "", optional_attendees: "", rooms: "" }, false],
    ["with a guest who is not the user", { attendees: OTHER }, true],
    ["with the user and a guest who is not", { attendees: `${ME}, ${OTHER}` }, true],
    ["with an optional guest who is not the user", { optional_attendees: OTHER }, true],
    ["with a room", { rooms: "room-4a@resource.example.com" }, true],
    ["with a room that carries the user's own address", { rooms: ME }, true],
    ["on a calendar that is not the primary one", { calendar_id: "team-calendar@group.example.com" }, true],
    ["on a calendar named by the user's own address", { calendar_id: ME }, true],
    ["on a calendar named by an empty string", { calendar_id: "" }, true],
    ["with guests as a list, where the schema says a string", { attendees: [ME] }, true],
    ["with a guest written with a display name, which the tool does not take", { attendees: `Ada <${ME}>` }, true],
    ["with guests as objects", { attendees: [{ email: ME }] }, true],
    ["with a guest field the rule has no reading for", { add_attendees: ME }, true],
  ])("an event %s", (_label, fields, expected) => {
    expect(create(fields)).toBe(expected);
  });
});

describe("drive_share_file: automatic only when the file is shared with the user's own address", () => {
  const share = (fields: Record<string, unknown>) => needsPerson("gws-mcp__drive_share_file", { file_id: "1AbCdEfGhIjKlMnOpQrStUvWxYz012345", role: "reader", ...fields });

  it.each<[string, Record<string, unknown>, boolean]>([
    ["with the user's other address", { email: ALSO_ME }, false],
    ["with the user's other address, as writer, without a notice", { email: ALSO_ME, role: "writer", notify: false }, false],
    ["with the user's address in capitals", { email: ME.toUpperCase() }, false],
    ["with someone else", { email: OTHER }, true],
    ["with someone else, without a notice", { email: OTHER, notify: false }, true],
    ["with no address", {}, true],
    ["with two addresses in the one field", { email: `${ME}, ${OTHER}` }, true],
    ["with a list, where the schema says a string", { email: [ME] }, true],
  ])("a share %s", (_label, fields, expected) => {
    expect(share(fields)).toBe(expected);
  });
});

describe("slack_dm_send: automatic only when the address the message is held to is the user's own", () => {
  const dm = (fields: Record<string, unknown>) => needsPerson("slack-mcp__slack_dm_send", { text: "Standup notes", ...fields });

  it.each<[string, Record<string, unknown>, boolean]>([
    ["to a user id, held to the user's address", { user: "U0123ABCD", expected_user_email: ME }, false],
    ["to the user's address, held to the user's address", { user: ME, expected_user_email: ME }, false],
    ["to a user id, held to someone else's address", { user: "U0123ABCD", expected_user_email: OTHER }, true],
    ["to someone else's address, held to the user's", { user: OTHER, expected_user_email: ME }, true],
    ["to a user id, with no expected address", { user: "U0123ABCD" }, true],
    ["to a user id, with an empty expected address", { user: "U0123ABCD", expected_user_email: "" }, true],
    ["with the user as a list", { user: ["U0123ABCD"], expected_user_email: ME }, true],
  ])("a message %s", (_label, fields, expected) => {
    expect(dm(fields)).toBe(expected);
  });
});

describe("Brevo: a send is automatic only when every recipient named is the user", () => {
  it.each<[string, unknown, boolean]>([
    ["to the user", [{ email: ME }], false],
    ["to the user by name, and to the user's other address", [{ email: ME, name: "Ada" }, { email: ALSO_ME }], false],
    ["to someone else", [{ email: OTHER }], true],
    ["to the user and someone else", [{ email: ME }, { email: OTHER }], true],
    ["to nobody", [], true],
    ["to a list of strings, where the schema says objects", [ME], true],
    ["to an object with no email", [{ name: "Ada" }], true],
    ["to one object, where the schema says a list", { email: ME }, true],
    ["with to left out", undefined, true],
  ])("a transactional email %s", (_label, to, expected) => {
    expect(needsPerson("brevo-mcp__email_send", { template_id: 3, params: { FIRSTNAME: "Ada" }, to })).toBe(expected);
  });

  it.each<[string, unknown, boolean]>([
    ["to the user", [ME], false],
    ["to both of the user's addresses", [ME, ALSO_ME], false],
    ["to the user and someone else", [ME, OTHER], true],
    ["to a list with one entry that is not a string", [ME, 5], true],
    ["to a list with an empty entry", [ME, ""], true],
    ["to an empty list", [], true],
    ["to a string, where the schema says a list", ME, true],
    ["with emails left out", undefined, true],
  ])("a campaign test %s", (_label, emails, expected) => {
    expect(needsPerson("brevo-mcp__campaign_send_test", { campaign_id: 12, emails })).toBe(expected);
  });
});

describe("gws_run: automatic only when the method is one known to read", () => {
  const run = (fields: Record<string, unknown>) => needsPerson("gws-mcp__gws_run", fields);

  it.each<[string, Record<string, unknown>, boolean]>([
    ["listing messages", { service: "gmail", resource: "users.messages", method: "list", params: { q: "is:unread" } }, false],
    ["getting a file, every page", { service: "drive", resource: "files", method: "get", params: { fileId: "1AbC" }, page_all: true }, false],
    ["reading several ranges", { service: "sheets", resource: "spreadsheets.values", method: "batchGet", params: { spreadsheetId: "1AbC" } }, false],
    ["reading the profile", { service: "gmail", resource: "users", method: "getProfile", params: { userId: "me" } }, false],
    ["asking who is busy", { service: "calendar", resource: "freebusy", method: "query", json_body: { items: [{ id: "primary" }] } }, false],
    ["sending a message", { service: "gmail", resource: "users.messages", method: "send", json_body: { raw: "VG86IGdyYWNl" } }, true],
    ["sending a message, with the body under its alias", { service: "gmail", resource: "users.messages", method: "send", body: { raw: "VG86IGdyYWNl" } }, true],
    ["creating a permission", { service: "drive", resource: "permissions", method: "create", params: { fileId: "1AbC" } }, true],
    ["inserting an event", { service: "calendar", resource: "events", method: "insert", params: { calendarId: "primary" } }, true],
    ["deleting a file", { service: "drive", resource: "files", method: "delete", params: { fileId: "1AbC" } }, true],
    ["patching an event", { service: "calendar", resource: "events", method: "patch" }, true],
    ["a method nobody has heard of", { service: "gmail", resource: "users.messages", method: "frobnicate" }, true],
    ["a method that reads but is not on the list", { service: "gmail", resource: "users.settings", method: "getVacation" }, true],
    ["a write carried in the method beside the resource", { service: "gmail", resource: "users", method: "messages.send" }, true],
    ["a read method with a space before it", { service: "gmail", resource: "users.messages", method: " list" }, true],
    ["an empty method", { service: "gmail", resource: "users.messages", method: "" }, true],
    ["no method", { service: "gmail", resource: "users.messages" }, true],
    ["a method that is a list", { service: "gmail", resource: "users.messages", method: ["list"] }, true],
    ["a read with an argument the tool does not take", { service: "gmail", resource: "users.messages", method: "list", then: "send" }, true],
  ])("%s", (_label, fields, expected) => {
    expect(run(fields)).toBe(expected);
  });
});

describe("jira_add_worklog: logging time is the user's own work, and a worklog that posts a comment is not", () => {
  const worklog = { issue_key: "OPS-12", time_spent: "1h 30m", started: "2026-01-05T09:00:00.000+0000" };

  it("is automatic with no comment, and needs a person when it carries one", () => {
    expect(needsPerson("atlassian-mcp__jira_add_worklog", worklog)).toBe(false);
    expect(needsPerson("atlassian-mcp__jira_add_worklog", { ...worklog, comment: "" })).toBe(false);
    expect(needsPerson("atlassian-mcp__jira_add_worklog", { ...worklog, comment: "Paired with the reviewer." })).toBe(true);
    // An argument the rule does not know still holds the call.
    expect(needsPerson("atlassian-mcp__jira_add_worklog", { ...worklog, notify: true })).toBe(true);
  });
});

describe("jira_link_issues: a link is the user's own work, and a link that posts a comment is not", () => {
  const link = { issue_key: "OPS-12", other_issue_key: "OPS-9", link_type: "blocks" };

  it("a link with no comment is automatic", () => {
    expect(needsPerson("atlassian-mcp__jira_link_issues", link)).toBe(false);
    expect(needsPerson("atlassian-mcp__jira_link_issues", { ...link, comment: "" })).toBe(false);
  });

  it("a link with a comment needs a person", () => {
    expect(needsPerson("atlassian-mcp__jira_link_issues", { ...link, comment: "Blocked on this." })).toBe(true);
  });
});

describe("campaigns, lists, and deleted issues: what may already be on its way to other people needs a person", () => {
  it("a change to a campaign, to a list's members, or the deletion of an issue always does", () => {
    expect(needsPerson("brevo-mcp__campaign_update", { campaign_id: 7, subject: "New subject" })).toBe(true);
    expect(needsPerson("brevo-mcp__list_members_update", { list_id: 3, add: [ME] })).toBe(true);
    expect(needsPerson("atlassian-mcp__jira_delete_issue", { issue_key: "OPS-12" })).toBe(true);
  });

  it("a new contact is automatic on no list, and needs a person when it is put on one", () => {
    const contact = { email: OTHER, attributes: { FIRSTNAME: "Grace" } };
    expect(needsPerson("brevo-mcp__contact_create", contact)).toBe(false);
    expect(needsPerson("brevo-mcp__contact_create", { ...contact, list_ids: [] })).toBe(false);
    expect(needsPerson("brevo-mcp__contact_create", { ...contact, list_ids: [3] })).toBe(true);
    expect(needsPerson("brevo-mcp__contact_create", { ...contact, list_ids: "3" })).toBe(true);
    // An argument the rule does not know still holds the call.
    expect(needsPerson("brevo-mcp__contact_create", { ...contact, lists: [3] })).toBe(true);
  });

  it("a change to a contact is automatic unless it puts the contact on a list", () => {
    const change = { identifier: OTHER, attributes: { FIRSTNAME: "Grace" } };
    expect(needsPerson("brevo-mcp__contact_update", change)).toBe(false);
    expect(needsPerson("brevo-mcp__contact_update", { ...change, list_ids: [] })).toBe(false);
    // Taking a contact off a list sends nothing to anyone.
    expect(needsPerson("brevo-mcp__contact_update", { ...change, unlink_list_ids: [3] })).toBe(false);
    expect(needsPerson("brevo-mcp__contact_update", { ...change, list_ids: [3] })).toBe(true);
    expect(needsPerson("brevo-mcp__contact_update", { ...change, list_ids: "3" })).toBe(true);
  });
});

describe("a call whose input is not an object of arguments needs a person", () => {
  it.each(namesOf("own-address"))("%s", (name) => {
    for (const input of NOT_ARGUMENTS) expect(needsPerson(name, input), JSON.stringify(input)).toBe(true);
  });

  it("an object that is not a plain one, even when its own arguments would pass", () => {
    const event = { summary: "Focus time", start: "2027-03-01T09:00:00", end: "2027-03-01T10:00:00" };
    expect(needsPerson("gws-mcp__calendar_create_event", event)).toBe(false);
    // The guest is on the prototype, where a reader of own arguments does not look.
    expect(needsPerson("gws-mcp__calendar_create_event", Object.assign(Object.create({ attendees: OTHER }), event))).toBe(true);
    class Call {
      summary = event.summary;
      start = event.start;
      end = event.end;
    }
    expect(needsPerson("gws-mcp__calendar_create_event", new Call())).toBe(true);
    expect(needsPerson("gws-mcp__calendar_create_event", Object.assign(Object.create(null), event))).toBe(false);
  });
});

describe("with no address of the user's known, nothing is the user's own", () => {
  const nobody = ownAddresses([], null);

  it("a send to any address needs a person", () => {
    expect(skillRunNeedsPerson("gws-mcp__gmail_send", { to: ME, subject: "Weekly digest" }, nobody)).toBe(true);
  });

  it("work on the user's own things, and an event with no guests, still do not", () => {
    expect(skillRunNeedsPerson("gws-mcp__tasks_create", { title: "Call back" }, nobody)).toBe(false);
    expect(skillRunNeedsPerson("gws-mcp__calendar_create_event", { summary: "Focus time", start: "2027-03-01", end: "2027-03-02" }, nobody)).toBe(false);
  });
});

describe("the skill-run rule and the ordinary write gate agree on what a write is", () => {
  const everyName = [...REGISTRY_CLASSIFICATION.map(([name]) => name), ...BUILT_IN_TOOLS.map((t) => t.definition.name), "some_unknown_tool"];

  it.each(everyName)("%s", (name) => {
    const ownWork = OUTWARD_RULES[name]?.kind === "own-work";
    // With no arguments to read, only a read and the user's own work pass.
    expect(needsPerson(name, null)).toBe(requireApprovalFor(name) && !ownWork);
  });
});

describe("ownAddresses: the user's own addresses, as the rule compares them", () => {
  it("lowercases, trims, and drops what is empty or missing", () => {
    expect([...ownAddresses([" Ada@Example.com ", "", "   ", null, undefined, ALSO_ME], "ADA@example.com")].sort()).toEqual([ALSO_ME, ME]);
  });

  it("takes the sign-in address when no account is connected", () => {
    expect([...ownAddresses([], ` ${ME} `)]).toEqual([ME]);
  });

  it("is empty when there is nothing to take", () => {
    expect(ownAddresses([], null).size).toBe(0);
    expect(ownAddresses([null, ""], undefined).size).toBe(0);
  });

  it("leaves out an address with a letter from outside ASCII, which could lowercase onto someone else's", () => {
    expect([...ownAddresses(["mi\u212Ae@example.com", ME], null)]).toEqual([ME]);
  });

  it("folds neither a plus address nor a dot", () => {
    const own = ownAddresses(["ada+work@example.com", "a.da@example.com"], null);
    expect(own.has("ada@example.com")).toBe(false);
    expect(own.has("ada+work@example.com")).toBe(true);
  });
});
