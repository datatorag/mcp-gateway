import { describe, expect, it, vi } from "vitest";
import { ALREADY_GONE, cleanupAll, cleanupOk } from "./cleanup";
import type { ToolResult } from "./types";

/**
 * A deferred cleanup that reads its answer. A refused cleanup used to be
 * discarded, so the case reported `cleanup: clean` over a live artifact.
 * Now the refusal throws with the tool's words, which the runner records as
 * `leaked`; an answer saying the target is already gone is tolerated and
 * noted; and none of it changes whether the case passed.
 */

const text = (words: string, isError = true): ToolResult => ({ content: [{ type: "text", text: words }], isError });

/** One real refusal per tool in the table, in the words its plugin answers. */
const GONE_ANSWERS: Record<string, string> = {
  "gws-mcp__calendar_delete_event":
    "Google Calendar has no event with the id evt123 on calendar primary in someone@example.test. It may have been deleted, it may be on another calendar, or it may belong to another connected Google account. (Google: 404 notFound, API error: {})",
  "gws-mcp__docs_delete":
    "Google Drive has no file or folder with the id file123 in someone@example.test. It may have been deleted for good. (Google: 404 notFound, API error: {})",
  "gws-mcp__sheets_delete":
    "Google Drive has no file or folder with the id file123 in this Google account. It may have been deleted for good. (Google: 404 notFound, API error: {})",
  "gws-mcp__slides_delete":
    "Google Drive has no file or folder with the id file123 in someone@example.test. (Google: 404 notFound, API error: {})",
  "gws-mcp__drive_trash_file":
    "Google Drive has no file or folder with the id file123 in someone@example.test. (Google: 404 notFound, API error: {})",
  "gws-mcp__gmail_delete_draft":
    "Gmail has no draft with the id r123 in someone@example.test. A draft stops existing once it is sent or deleted. (Google: 404 notFound, API error: {})",
  "gws-mcp__gmail_delete_label":
    'Error: API error: {"error":{"code":404,"message":"Not Found","reason":"notFound"}}',
  "gws-mcp__sheets_delete_tab": 'Error: No sheet named "rename-old-abc" in this spreadsheet. Existing tabs: "Sheet1".',
  "atlassian-mcp__jira_delete_issue":
    'Error: Jira DELETE /issue/SMK-12?deleteSubtasks=false failed (404): {"errorMessages":["Issue does not exist or you do not have permission to see it."],"errors":{}}',
  skills_delete: 'No skill of yours named "smoke-abc". Call skills_search to see your skills.',
  "atlassian-mcp__confluence_delete_page":
    'Error: Confluence v2 DELETE /pages/123456 failed (404): {"errors":[{"status":404,"code":"NOT_FOUND","title":"Not Found"}]}',
  "gws-mcp__contacts_delete":
    "Google Contacts has no contact with the id people/c123 in someone@example.test. It may have been deleted. (Google: 404 notFound, API error: {})",
  "gws-mcp__tasks_delete":
    'Google Tasks has no task with the id t123 on task list l123 in someone@example.test. It may have been deleted. (Google: 400 invalid, API error: {"error":{"code":400,"message":"Invalid task ID"}})',
  "notion-mcp__notion_update_page":
    "Error: Notion did not find this page or database. Notion gives the same answer for a page that does not exist and for one that is not shared with the DataToRAG connection, so either is possible. (Notion: 404 object_not_found)",
  "notion-mcp__notion_delete_comment":
    "Error: Notion did not find this comment. Notion gives the same answer for a comment that does not exist. (Notion: 404 object_not_found)",
  "slack-mcp__slack_message_update": "Error: Slack answered chat.update with message_not_found.",
};

describe("cleanupOk", () => {
  it("returns quietly on a successful cleanup and adds nothing", () => {
    const evidence = vi.fn();
    expect(() => cleanupOk({ evidence }, "gws-mcp__calendar_delete_event", text("Event deleted.", false))).not.toThrow();
    expect(evidence).not.toHaveBeenCalled();
  });

  it("throws on a refused cleanup, naming the tool and carrying its words", () => {
    const evidence = vi.fn();
    const refused = text("Error: the send guard refused this delete: the event is not one this run created");
    expect(() => cleanupOk({ evidence }, "gws-mcp__calendar_delete_event", refused)).toThrow(
      /calendar_delete_event refused the cleanup: Error: the send guard refused this delete/
    );
  });

  it("cuts the tool's words to about 300 characters", () => {
    const long = text(`Error: ${"x".repeat(1000)}`);
    let message = "";
    try {
      cleanupOk({ evidence: () => {} }, "gws-mcp__docs_delete", long);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/\.\.\.$/);
    expect(message.length).toBeLessThan(400);
  });

  it("throws on a refusal from a tool that has no already-gone answer at all", () => {
    expect(() =>
      cleanupOk({ evidence: () => {} }, "gws-mcp__sheets_clear", text("Error: API error: {}"))
    ).toThrow(/sheets_clear refused the cleanup/);
  });

  for (const [tool, words] of Object.entries(GONE_ANSWERS)) {
    it(`tolerates ${tool}'s already-gone answer and notes it`, () => {
      const evidence = vi.fn();
      const gone = text(words, tool !== "skills_delete");
      expect(() => cleanupOk({ evidence }, tool, gone)).not.toThrow();
      expect(evidence).toHaveBeenCalledWith(expect.stringMatching(/already gone/));
    });
  }

  it("has a table entry for every tool those answers come from, and no other", () => {
    expect(Object.keys(ALREADY_GONE).sort()).toEqual(Object.keys(GONE_ANSWERS).sort());
  });

  it("never matches a generic error with any tool's already-gone pattern", () => {
    const generic = [
      "Error",
      "error",
      "Error: something went wrong",
      "Error: Internal error",
      'Error: API error: {"error":{"code":500,"message":"Internal error"}}',
      'Error: API error: {"error":{"code":403,"message":"The caller does not have permission"}}',
      'Error: API error: {"error":{"code":400,"message":"Invalid label"}}',
      "Error: Jira DELETE /issue/SMK-12?deleteSubtasks=false failed (403): Forbidden",
      "Error: not found",
      "Not found",
      "(Google: 404 notFound)",
      "Google Tasks has no task list with the id l123 in someone@example.test. (Google: 400 invalid, API error: {})",
      "Error: Notion answered 400 validation_error: body failed validation",
      "Error: Slack answered chat.update with cant_update_message.",
      "Error: Confluence v2 DELETE /pages/123456 failed (403): Forbidden",
    ];
    for (const tool of Object.keys(ALREADY_GONE)) {
      for (const words of generic) {
        expect(() => cleanupOk({ evidence: () => {} }, tool, text(words)), `${tool}: ${words}`).toThrow(/refused the cleanup/);
      }
    }
  });

  it("never lets one tool's already-gone answer excuse another tool's refusal", () => {
    for (const tool of Object.keys(ALREADY_GONE)) {
      for (const [other, words] of Object.entries(GONE_ANSWERS)) {
        // The Drive-backed deletes share one pattern on purpose: they all
        // fail on Drive's own files resource, in the same words.
        if (ALREADY_GONE[other].some((p) => ALREADY_GONE[tool].includes(p))) continue;
        expect(() => cleanupOk({ evidence: () => {} }, tool, text(words)), `${tool} given ${other}`).toThrow();
      }
    }
  });
});

describe("cleanupAll", () => {
  it("tries every item when one is refused, then throws once with that item's words", async () => {
    const tried: string[] = [];
    const run = cleanupAll(["a", "b", "c"], async (item) => {
      tried.push(item);
      if (item === "b") cleanupOk({ evidence: () => {} }, "gws-mcp__docs_delete", text(`Error: the send guard refused ${item}`));
    });
    await expect(run).rejects.toThrow(/1 of 3 cleanups failed: gws-mcp__docs_delete refused the cleanup: Error: the send guard refused b/);
    expect(tried).toEqual(["a", "b", "c"]);
  });

  it("carries every refusal's words, and a thrown call's too", async () => {
    const run = cleanupAll([1, 2, 3], async (n) => {
      if (n === 1) throw new Error("socket hang up on 1");
      if (n === 3) cleanupOk({ evidence: () => {} }, "gws-mcp__sheets_delete_tab", text("Error: refused 3"));
    });
    await expect(run).rejects.toThrow(/2 of 3 cleanups failed: socket hang up on 1; gws-mcp__sheets_delete_tab refused the cleanup: Error: refused 3/);
  });

  it("returns quietly when every item is cleaned or already gone", async () => {
    const evidence = vi.fn();
    await expect(
      cleanupAll(["x", "y"], async (item) => {
        cleanupOk({ evidence }, "gws-mcp__sheets_delete_tab", item === "x" ? text("deleted", false) : text(GONE_ANSWERS["gws-mcp__sheets_delete_tab"]));
      })
    ).resolves.toBeUndefined();
    expect(evidence).toHaveBeenCalledTimes(1);
  });

  it("does nothing for no items", async () => {
    await expect(cleanupAll([], async () => { throw new Error("never"); })).resolves.toBeUndefined();
  });
});
