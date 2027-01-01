import { describe, expect, it } from "vitest";
import { ASKED_FIRST, cannotBeShown, NOT_ASKED_FIRST, waitsForUser } from "./ask-first-rule";
import { OUTWARD_RULES, ownAddresses } from "./outward-targets";

const ME = "ada@example.com";
const OWN = ownAddresses([ME], null);
const waits = (tool: string, args: Record<string, unknown>) => waitsForUser(`gws-mcp__${tool}`, args, OWN);

describe("which calls wait for the user", () => {
  it("is decided for every Google tool that can reach somebody else", () => {
    const outward = Object.entries(OUTWARD_RULES)
      .filter(([name, rule]) => name.startsWith("gws-mcp__") && rule.kind !== "own-work")
      .map(([name]) => name);
    expect([...ASKED_FIRST, ...NOT_ASKED_FIRST].sort()).toEqual(outward.sort());
  });

  it.each([
    ["gmail_send", { to: "bo@example.net", subject: "Hi", body: "x" }],
    ["gmail_send", { to: ME, bcc: "bo@example.net", subject: "Hi", body: "x" }],
    ["gmail_forward", { message_id: "m", to: "bo@example.net" }],
    ["gmail_reply", { message_id: "m", body: "x" }],
    ["gmail_send_draft", { draft_id: "d" }],
    ["drive_share_file", { file_id: "f", email: "bo@example.net", role: "reader" }],
    ["drive_delete_trashed_file", { file_id: "f", expected_name: "Plan" }],
    ["calendar_create_event", { summary: "x", start: "a", end: "b", attendees: "bo@example.net" }],
    ["calendar_update_event", { event_id: "e", summary: "x" }],
    ["calendar_respond_to_event", { event_id: "e", response: "accepted", comment: "see you" }],
    ["gws_run", { service: "gmail", resource: "users.messages", method: "send" }],
    // An argument the table does not know cannot be read as harmless.
    ["gmail_send", { to: ME, subject: "Hi", body: "x", reply_to: "bo@example.net" }],
  ])("%s %j waits", (tool, args) => expect(waits(tool, args)).toBe(true));

  it.each([
    ["gmail_send", { to: ME, subject: "Digest", body: "x" }],
    ["gmail_create_draft", { to: "bo@example.net", subject: "Hi", body: "x" }],
    ["gmail_trash", { message_id: "m" }],
    ["gmail_read", { message_id: "m" }],
    ["calendar_create_event", { summary: "x", start: "a", end: "b" }],
    ["calendar_respond_to_event", { event_id: "e", response: "accepted" }],
    ["calendar_delete_event", { event_id: "e" }],
    ["gws_run", { service: "gmail", resource: "users.messages", method: "list" }],
  ])("%s %j does not", (tool, args) => expect(waits(tool, args)).toBe(false));

  it("leaves every other service alone", () => {
    for (const tool of ["atlassian-mcp__jira_add_comment", "notion-mcp__notion_create_comment", "slack-mcp__slack_message_post"]) {
      expect(waitsForUser(tool, { text: "x" }, OWN)).toBe(false);
    }
  });
});

describe("a call that cannot be put to the user as it is", () => {
  it.each([
    ["gmail_reply", { message_id: "m", body: "x" }, "reply-recipients"],
    ["gmail_reply", { message_id: "m", body: "x", to: "bo@example.net", expected_to: " " }, "reply-recipients"],
    ["gmail_reply", { message_id: "m", body: "x", expected_to: "bo@example.net" }, null],
    ["gws_run", { service: "gmail", resource: "users.messages", method: "send" }, "raw-send"],
    ["gws_run", { service: "gmail", resource: "users", method: "drafts.send" }, "raw-send"],
    ["gws_run", { service: " Gmail", resource: "users.drafts", method: "SEND " }, "raw-send"],
    ["gws_run", { service: "gmail", resource: "users.drafts", method: "create" }, null],
    ["gws_run", { service: "drive", resource: "permissions", method: "create" }, null],
  ])("%s %j: %s", (tool, args, why) => expect(cannotBeShown(`gws-mcp__${tool}`, args)).toBe(why));
});
