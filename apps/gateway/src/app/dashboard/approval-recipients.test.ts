import { describe, expect, it } from "vitest";

import { OUTWARD_RULES } from "@/gateway/outward-targets";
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
    // A rule with conditions and no target field.
    expect(recipientLines("gws-mcp__gws_run", { service: "gmail", method: "send", ...args })).toEqual([]);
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
