import { describe, expect, it } from "vitest";
import { callRecordOf } from "./call-record";
import { HELD_FOR_APPROVAL_MESSAGE, HELD_FOR_APPROVAL_META_KEY, heldForApprovalResult } from "../held-for-approval";

const SEND = "gws-mcp__gmail_send";

describe("a call record says when the gateway held the call", () => {
  it("held, an error, and not a success, for the gateway's own refusal", () => {
    expect(callRecordOf(SEND, {}, heldForApprovalResult())).toMatchObject({
      heldForApproval: true,
      isError: true,
      succeeded: false,
      mark: null,
    });
  });

  it("says when the call was held as a step a skill run never takes, from the answer and not from the tool's name", () => {
    const RAW = "gws-mcp__gws_run";
    const gone = { service: "gmail", resource: "users.messages", method: "delete" };
    expect(callRecordOf(RAW, gone, heldForApprovalResult(RAW, gone))).toMatchObject({ heldForApproval: true, heldAsNever: true });
    expect(callRecordOf("gws-mcp__drive_delete_trashed_file", {}, heldForApprovalResult("gws-mcp__drive_delete_trashed_file"))).toMatchObject({
      heldForApproval: true,
      heldAsNever: true,
    });
    // A held send, and a raw write held as one that needs a person: held, and the record carries no such flag.
    expect(callRecordOf(SEND, {}, heldForApprovalResult(SEND))).not.toHaveProperty("heldAsNever");
    const write = { service: "drive", resource: "files", method: "update" };
    expect(callRecordOf(RAW, write, heldForApprovalResult(RAW, write))).not.toHaveProperty("heldAsNever");
    // Nor does an answer the gateway did not hold, whatever the tool is.
    expect(callRecordOf("gws-mcp__drive_delete_trashed_file", {}, { content: [{ type: "text", text: "ok" }] })).not.toHaveProperty("heldAsNever");
  });

  it("not held for the refusal's words without its mark", () => {
    const said = { content: [{ type: "text", text: HELD_FOR_APPROVAL_MESSAGE }], isError: true };
    expect(callRecordOf(SEND, {}, said).heldForApproval).toBe(false);
  });

  it("not held for an ordinary answer, an ordinary error, or a result with no shape to read", () => {
    expect(callRecordOf(SEND, {}, { content: [{ type: "text", text: "Sent." }] })).toMatchObject({
      heldForApproval: false,
      succeeded: true,
    });
    expect(callRecordOf(SEND, {}, { content: [], isError: true }).heldForApproval).toBe(false);
    expect(callRecordOf(SEND, {}, "a capped result").heldForApproval).toBe(false);
    expect(callRecordOf(SEND, {}, { _meta: { [HELD_FOR_APPROVAL_META_KEY]: "yes" } }).heldForApproval).toBe(false);
  });
});
