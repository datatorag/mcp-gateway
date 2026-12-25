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
