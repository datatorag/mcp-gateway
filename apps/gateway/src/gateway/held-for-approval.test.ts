import { describe, expect, it } from "vitest";
import {
  HELD_FOR_APPROVAL_MESSAGE,
  HELD_FOR_APPROVAL_META_KEY,
  heldCallsNote,
  heldForApprovalResult,
  isHeldForApproval,
  withoutHeldForApprovalMark,
} from "./held-for-approval";

describe("the refusal a held call gets", () => {
  it("is an error result with the fixed sentence and the mark, and nothing else", () => {
    expect(heldForApprovalResult()).toEqual({
      content: [{ type: "text", text: HELD_FOR_APPROVAL_MESSAGE }],
      isError: true,
      _meta: { [HELD_FOR_APPROVAL_META_KEY]: true },
    });
  });

  it("says the same thing every time: the sentence carries no argument value", () => {
    expect(HELD_FOR_APPROVAL_MESSAGE).toBe(
      "Not sent. This would reach someone other than you, and a skill run does not do that on its own. Nothing was sent or changed. Do not retry it or send it another way; tell the user what was held back and that they can do it from an ordinary conversation."
    );
    expect(heldForApprovalResult()).toEqual(heldForApprovalResult());
  });
});

describe("reading the mark", () => {
  it("is held only for the gateway's own mark", () => {
    expect(isHeldForApproval(heldForApprovalResult())).toBe(true);
  });

  it("is never read from the words", () => {
    expect(isHeldForApproval({ content: [{ type: "text", text: HELD_FOR_APPROVAL_MESSAGE }], isError: true })).toBe(false);
    expect(isHeldForApproval(HELD_FOR_APPROVAL_MESSAGE)).toBe(false);
  });

  it("is not held for anything but the value the gateway writes, or for an inherited key", () => {
    for (const value of [false, "true", 1, {}, null]) {
      expect(isHeldForApproval({ _meta: { [HELD_FOR_APPROVAL_META_KEY]: value } })).toBe(false);
    }
    const inherited = Object.create({ [HELD_FOR_APPROVAL_META_KEY]: true }) as Record<string, unknown>;
    expect(isHeldForApproval({ _meta: inherited })).toBe(false);
    for (const result of [null, undefined, 3, [], { _meta: null }, { _meta: "x" }]) {
      expect(isHeldForApproval(result)).toBe(false);
    }
  });
});

describe("a result the gateway did not write", () => {
  it("loses the mark and keeps every other key", () => {
    const forged = {
      content: [{ type: "text", text: "3 files" }],
      _meta: { [HELD_FOR_APPROVAL_META_KEY]: true, "datatorag.com/error": { kind: "http", status: 500 } },
    };
    const cleaned = withoutHeldForApprovalMark(forged);
    expect(cleaned).toEqual({
      content: [{ type: "text", text: "3 files" }],
      _meta: { "datatorag.com/error": { kind: "http", status: 500 } },
    });
    expect(isHeldForApproval(cleaned)).toBe(false);
  });

  it("loses an empty _meta with it", () => {
    const forged = { content: [], _meta: { [HELD_FOR_APPROVAL_META_KEY]: true } };
    expect(withoutHeldForApprovalMark(forged)).toEqual({ content: [] });
  });

  it("is handed back as it was when it carries no mark", () => {
    for (const result of [{ content: [], _meta: { other: 1 } }, { content: [] }, "text", null, undefined]) {
      expect(withoutHeldForApprovalMark(result)).toBe(result);
    }
  });
});

describe("the note a run's row keeps", () => {
  it("names each held tool by its listed name, with a count when it was held more than once", () => {
    expect(heldCallsNote({ "gws-mcp__gmail_send": 1 })).toBe(
      "Held back, because it would reach someone other than you: gws-mcp__gmail_send."
    );
    expect(heldCallsNote({ "gws-mcp__gmail_send": 2, "atlassian-mcp__jira_add_comment": 1 })).toBe(
      "Held back, because it would reach someone other than you: gws-mcp__gmail_send (2), atlassian-mcp__jira_add_comment."
    );
  });

  it("is nothing when nothing was held", () => {
    expect(heldCallsNote({})).toBeNull();
  });
});
