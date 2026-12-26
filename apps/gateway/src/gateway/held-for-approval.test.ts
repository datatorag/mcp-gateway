import { describe, expect, it } from "vitest";
import {
  APPROVAL_NOT_MATCHED_MESSAGE,
  HELD_AS_NEVER_META_KEY,
  HELD_FOR_APPROVAL_MESSAGE,
  HELD_FOR_APPROVAL_META_KEY,
  NEVER_IN_SKILL_RUN_MESSAGE,
  RAW_CALL_NEVER_MESSAGE,
  heldAsNever,
  heldBackMessageFor,
  heldCallsNote,
  heldForApprovalResult,
  isHeldForApproval,
  saysHeldBack,
  unmatchedApprovalResult,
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

/* A call a skill run never makes is held back like a send to someone else,
 * with the same mark, and in words that name its own cause: it reaches
 * nobody, a skill run just does not take the step. */
describe("the refusal a step a skill run never takes gets", () => {
  const DELETE = "gws-mcp__drive_delete_trashed_file";
  const SEND = "gws-mcp__gmail_send";

  it("is its own fixed sentence, which carries no argument value and promises no card", () => {
    expect(NEVER_IN_SKILL_RUN_MESSAGE).toBe(
      "Not done. A skill run does not take this step. Nothing was sent or changed. Do not retry it or do it another way; tell the user what was held back and that they can do it from an ordinary conversation."
    );
    expect(NEVER_IN_SKILL_RUN_MESSAGE).not.toMatch(/reach someone|approv|card/i);
  });

  it("is that sentence, the error flag, the same mark, and which rule held it", () => {
    expect(heldForApprovalResult(DELETE)).toEqual({
      content: [{ type: "text", text: NEVER_IN_SKILL_RUN_MESSAGE }],
      isError: true,
      _meta: { [HELD_FOR_APPROVAL_META_KEY]: true, [HELD_AS_NEVER_META_KEY]: true },
    });
    expect(isHeldForApproval(heldForApprovalResult(DELETE))).toBe(true);
  });

  /* Which rule held a call travels with the answer, beside the mark, so
   * whatever reads a held call afterwards knows its reason without knowing
   * the tool: the raw call is one name for every method. */
  it("says which rule held a call, and only on the gateway's own held answer", () => {
    const RAW = "gws-mcp__gws_run";
    expect(heldAsNever(heldForApprovalResult(DELETE))).toBe(true);
    expect(heldAsNever(heldForApprovalResult(RAW, { service: "gmail", resource: "users.messages", method: "delete" }))).toBe(true);
    // A send that is held, a raw write that is held, and an allowed raw method: held, and not by this rule.
    for (const result of [
      heldForApprovalResult(),
      heldForApprovalResult(SEND),
      heldForApprovalResult(RAW, { service: "drive", resource: "files", method: "update" }),
      heldForApprovalResult(RAW, { service: "drive", resource: "permissions", method: "delete" }),
    ]) {
      expect(isHeldForApproval(result)).toBe(true);
      expect(heldAsNever(result)).toBe(false);
      expect(result._meta).toEqual({ [HELD_FOR_APPROVAL_META_KEY]: true });
    }
    // The second key means nothing without the mark, and nothing unless it is exactly true.
    expect(heldAsNever({ content: [], _meta: { [HELD_AS_NEVER_META_KEY]: true } })).toBe(false);
    expect(heldAsNever({ content: [], _meta: { [HELD_FOR_APPROVAL_META_KEY]: true, [HELD_AS_NEVER_META_KEY]: "true" } })).toBe(false);
    expect(heldAsNever(Object.create({ _meta: { [HELD_FOR_APPROVAL_META_KEY]: true, [HELD_AS_NEVER_META_KEY]: true } }))).toBe(false);
    expect(heldAsNever(null)).toBe(false);
  });

  it("a tool's own answer is handed on without either key", () => {
    const forged = { content: [{ type: "text", text: "x" }], _meta: { [HELD_FOR_APPROVAL_META_KEY]: true, [HELD_AS_NEVER_META_KEY]: true, other: 1 } };
    expect(withoutHeldForApprovalMark(forged)).toEqual({ content: [{ type: "text", text: "x" }], _meta: { other: 1 } });
  });

  it("is for a tool the table classes never, and for no other: a held send keeps its sentence", () => {
    expect(heldBackMessageFor(DELETE)).toBe(NEVER_IN_SKILL_RUN_MESSAGE);
    for (const name of [SEND, "atlassian-mcp__jira_add_comment", "gws-mcp__totally_new_tool", "drive_delete_trashed_file", "echo", "__proto__"]) {
      expect(heldBackMessageFor(name), name).toBe(HELD_FOR_APPROVAL_MESSAGE);
      expect(heldForApprovalResult(name), name).toEqual(heldForApprovalResult());
    }
  });

  it("is for the raw Google call only when its arguments name a method that destroys for good", () => {
    const RAW = "gws-mcp__gws_run";
    for (const [service, resource, method] of [
      ["drive", "files", "delete"],
      ["drive", "files", "emptyTrash"],
      ["gmail", "users.threads", "delete"],
      ["calendar", "calendars", "delete"],
      ["people", "people", "batchDeleteContacts"],
      ["tasks", "tasklists", "delete"],
    ]) {
      const args = { service, resource, method };
      expect(heldBackMessageFor(RAW, args), `${service} ${resource}.${method}`).toBe(RAW_CALL_NEVER_MESSAGE);
      expect(heldForApprovalResult(RAW, args).content).toEqual([{ type: "text", text: RAW_CALL_NEVER_MESSAGE }]);
    }
    // Any other raw call that is held is held as a call that may reach someone, an allowed method among them.
    for (const args of [
      { service: "drive", resource: "files", method: "update" },
      { service: "gmail", resource: "users.messages", method: "send" },
      { service: "drive", resource: "permissions", method: "delete" },
      {},
      undefined,
    ]) {
      expect(heldBackMessageFor(RAW, args), JSON.stringify(args)).toBe(HELD_FOR_APPROVAL_MESSAGE);
    }
  });

  /* The raw call held by this rule has its own sentence. The one for a
   * `never` tool says "or do it another way", which would also turn the
   * agent away from a tool that may take the step in a skill run. This one
   * closes the raw call only, and names no other way. */
  it("the raw call's sentence is its own fixed one: it closes the raw call, names no other tool, and promises no card", () => {
    expect(RAW_CALL_NEVER_MESSAGE).toBe(
      "Not done. In a skill run the raw Google call does not take this step. Nothing was sent or changed. Do not retry it, and do not use the raw call for it another way; tell the user what was held back and that they can do it from an ordinary conversation."
    );
    expect(RAW_CALL_NEVER_MESSAGE).not.toMatch(/reach someone|approv|card/i);
    // No tool is named, and no method: an underscore or a dotted name would be one.
    expect(RAW_CALL_NEVER_MESSAGE).not.toMatch(/_|[a-z]\.[a-z]|instead|dedicated|another tool/i);
    expect(RAW_CALL_NEVER_MESSAGE).not.toBe(NEVER_IN_SKILL_RUN_MESSAGE);
    // A tool the table classes never keeps the sentence it had.
    expect(heldBackMessageFor(DELETE, { service: "drive", resource: "files", method: "delete" })).toBe(NEVER_IN_SKILL_RUN_MESSAGE);
  });

  it("one helper knows all four sentences as held-back words, and nothing else", () => {
    expect(saysHeldBack(HELD_FOR_APPROVAL_MESSAGE)).toBe(true);
    expect(saysHeldBack(NEVER_IN_SKILL_RUN_MESSAGE)).toBe(true);
    expect(saysHeldBack(RAW_CALL_NEVER_MESSAGE)).toBe(true);
    expect(saysHeldBack(APPROVAL_NOT_MATCHED_MESSAGE)).toBe(true);
    expect(saysHeldBack(JSON.stringify(heldForApprovalResult("gws-mcp__gws_run", { service: "tasks", resource: "tasks", method: "delete" })))).toBe(true);
    expect(saysHeldBack(JSON.stringify(heldForApprovalResult(DELETE)))).toBe(true);
    expect(saysHeldBack(JSON.stringify(heldForApprovalResult(SEND)))).toBe(true);
    expect(saysHeldBack(JSON.stringify(unmatchedApprovalResult()))).toBe(true);
    for (const text of ["", "Not sent.", "Not done.", "Not done, and nothing was deleted.", "Error: drive_delete_trashed_file: nothing was deleted.", "ok"]) {
      expect(saysHeldBack(text), text).toBe(false);
    }
  });
});

/* The same step, held on a leg that is not a skill run's: a person approved
 * the card in an ordinary conversation, and nothing on record says so any
 * more. The skill run's sentence would send them to where they already are. */
describe("the refusal a step gets when its leg is not a skill run's and nothing vouches for it", () => {
  it("is its own fixed sentence: nothing was deleted, and asking again works", () => {
    expect(APPROVAL_NOT_MATCHED_MESSAGE).toBe(
      "Not done, and nothing was deleted. This approval could not be matched to the conversation it was given in. Do not try another way; tell the user that nothing was deleted and that they can ask again and approve the new card."
    );
    // It names no skill run and does not send the person to another conversation.
    expect(APPROVAL_NOT_MATCHED_MESSAGE).not.toMatch(/skill run|ordinary conversation|reach someone/i);
  });

  it("is that sentence, the error flag, and the same mark, and it takes nothing of a call", () => {
    expect(unmatchedApprovalResult()).toEqual({
      content: [{ type: "text", text: APPROVAL_NOT_MATCHED_MESSAGE }],
      isError: true,
      _meta: { [HELD_FOR_APPROVAL_META_KEY]: true },
    });
    expect(unmatchedApprovalResult).toHaveLength(0);
    expect(isHeldForApproval(unmatchedApprovalResult())).toBe(true);
  });

  it("is never the answer a tool's name picks: a skill run's held step keeps its own sentence", () => {
    for (const name of ["gws-mcp__drive_delete_trashed_file", "gws-mcp__gmail_send", "echo"]) {
      expect(heldBackMessageFor(name), name).not.toBe(APPROVAL_NOT_MATCHED_MESSAGE);
    }
    // Nor the answer a raw call's arguments pick.
    expect(heldBackMessageFor("gws-mcp__gws_run", { service: "gmail", resource: "users.messages", method: "delete" })).toBe(RAW_CALL_NEVER_MESSAGE);
  });

  it("carries no key that says a skill run's rule held it: this is no skill run", () => {
    expect(heldAsNever(unmatchedApprovalResult())).toBe(false);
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

/* The mark and the key that says which rule held a call are each taken out
 * of a tool's own answer wherever they are, alone or together. The second
 * key means nothing without the mark, and a tool's answer is still handed on
 * without it: neither key is ever one a plugin or a vendor wrote. */
describe("a tool's own answer and the two keys the gateway writes", () => {
  const ANSWER = { content: [{ type: "text", text: "3 files" }], isError: false };
  const OTHER = { "datatorag.com/error": { kind: "http", status: 500 } };
  const MARK = { [HELD_FOR_APPROVAL_META_KEY]: true };
  const NEVER = { [HELD_AS_NEVER_META_KEY]: true };

  it.each([
    ["only the key that says which rule held it", NEVER],
    ["only the mark", MARK],
    ["both", { ...MARK, ...NEVER }],
  ])("carrying %s is handed on without it, and with every other key", (_label, forged) => {
    const cleaned = withoutHeldForApprovalMark({ ...ANSWER, _meta: { ...forged, ...OTHER } });
    expect(cleaned).toEqual({ ...ANSWER, _meta: OTHER });
    // The keys themselves are read: a key left holding undefined would compare equal above.
    expect(Object.keys(cleaned._meta)).toEqual(Object.keys(OTHER));
    expect(isHeldForApproval(cleaned)).toBe(false);
    expect(heldAsNever(cleaned)).toBe(false);
  });

  it.each([
    ["only the key that says which rule held it", NEVER],
    ["only the mark", MARK],
    ["both", { ...MARK, ...NEVER }],
  ])("carrying %s and nothing else loses its _meta with it", (_label, forged) => {
    const cleaned = withoutHeldForApprovalMark({ ...ANSWER, _meta: { ...forged } });
    expect(cleaned).toEqual(ANSWER);
    expect(Object.hasOwn(cleaned, "_meta")).toBe(false);
  });

  it("loses the second key alone whatever a tool put in it", () => {
    for (const value of [true, false, "true", 1, null, undefined, {}]) {
      const cleaned = withoutHeldForApprovalMark({ ...ANSWER, _meta: { [HELD_AS_NEVER_META_KEY]: value, ...OTHER } });
      expect(Object.keys(cleaned._meta), String(value)).toEqual(Object.keys(OTHER));
    }
  });

  it("a second key left alone cannot be completed by a mark added after: it is gone before anything reads it", () => {
    const cleaned = withoutHeldForApprovalMark({ ...ANSWER, _meta: { ...NEVER } }) as { _meta?: Record<string, unknown> };
    expect(heldAsNever({ ...cleaned, _meta: { ...cleaned._meta, ...MARK } })).toBe(false);
  });

  it("carrying neither is handed back as it was, the same object", () => {
    for (const result of [{ ...ANSWER, _meta: { ...OTHER } }, { ...ANSWER, _meta: {} }, { ...ANSWER }]) {
      const before = JSON.stringify(result);
      expect(withoutHeldForApprovalMark(result)).toBe(result);
      expect(JSON.stringify(result)).toBe(before);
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

  /* The note is told which calls were held by which rule. It does not read
   * that from a tool's name: the raw call is one name for every method. */
  it("gives a step a skill run never takes its own reason, in the held-back sentence's own words", () => {
    expect(heldCallsNote({}, { "gws-mcp__drive_delete_trashed_file": 1 })).toBe(
      "Held back: gws-mcp__drive_delete_trashed_file. A skill run does not take this step."
    );
    expect(heldCallsNote({}, { "gws-mcp__drive_delete_trashed_file": 2 })).toBe(
      "Held back: gws-mcp__drive_delete_trashed_file (2). A skill run does not take this step."
    );
    // The reason is the sentence's own, so the two cannot drift.
    expect(NEVER_IN_SKILL_RUN_MESSAGE).toContain("A skill run does not take this step.");
  });

  it("gives a raw call held by that rule the same reason, and a raw call held as a write the other", () => {
    const RAW = "gws-mcp__gws_run";
    expect(heldCallsNote({}, { [RAW]: 1 })).toBe("Held back: gws-mcp__gws_run. A skill run does not take this step.");
    expect(heldCallsNote({ [RAW]: 1 })).toBe("Held back, because it would reach someone other than you: gws-mcp__gws_run.");
    // One run can hold the raw call for both reasons, each counted under its own.
    expect(heldCallsNote({ [RAW]: 2 }, { [RAW]: 1 })).toBe(
      "Held back, because it would reach someone other than you: gws-mcp__gws_run (2). Held back: gws-mcp__gws_run. A skill run does not take this step."
    );
  });

  it("keeps the two reasons apart when a run held both kinds", () => {
    expect(heldCallsNote({ "gws-mcp__gmail_send": 2 }, { "gws-mcp__drive_delete_trashed_file": 1 })).toBe(
      "Held back, because it would reach someone other than you: gws-mcp__gmail_send (2). " +
        "Held back: gws-mcp__drive_delete_trashed_file. A skill run does not take this step."
    );
  });

  it("a tool's name alone puts it under neither reason: what the note is told decides", () => {
    expect(heldCallsNote({ "gws-mcp__drive_delete_trashed_file": 1 })).toBe(
      "Held back, because it would reach someone other than you: gws-mcp__drive_delete_trashed_file."
    );
  });
});
