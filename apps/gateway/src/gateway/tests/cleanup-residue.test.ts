import { describe, expect, it, vi } from "vitest";
import { runOneCase, type ContextParts } from "./runner";
import { d7SheetsTab } from "./cases/d7-sheets-tab";
import { sh4SheetsRename } from "./cases/sh4-sheets-rename";
import { dr9PdfUnreadable } from "./cases/dr9-pdf-unreadable";
import { d12ReplyThreads } from "./cases/d12-reply-threads";
import { fd7ContentOntoJira } from "./cases/fd7-content-onto-jira";
import type { TestCase } from "./types";
import type { ToolResult } from "./types";

/**
 * Real cases driven through the runner with a cleanup that is refused, that
 * finds its target already gone, or that works. Kept apart from the helper's
 * own tests so it runs against case code that does not use the helper, which
 * is how it was seen failing before the cases read their cleanup answers.
 */

const text = (words: string, isError = true): ToolResult => ({ content: [{ type: "text", text: words }], isError });

/** The context half a case needs, with `call` answering per tool. */
type Answer = ToolResult | ((args: Record<string, unknown>) => ToolResult);

function partsWith(answers: Record<string, Answer>, over: Partial<ContextParts> = {}): () => ContextParts {
  return () => ({
    call: vi.fn(async (tool: string, args: Record<string, unknown>) => {
      const answer = answers[tool];
      if (!answer) throw new Error(`unexpected call ${tool}`);
      return typeof answer === "function" ? answer(args) : answer;
    }),
    rpc: vi.fn(),
    http: vi.fn(),
    fixture: vi.fn().mockReturnValue("fixture-id"),
    address: vi.fn().mockReturnValue("role@example.test"),
    trashOwnMessage: vi.fn().mockResolvedValue("trashed"),
    from: vi.fn().mockReturnValue({ spreadsheetId: "sheet-1" }),
    share: vi.fn(),
    gateway: { registrySurface: vi.fn(), classify: vi.fn(), nonAdminView: vi.fn() },
    ...over,
  });
}

describe("a real case whose cleanup is refused (D7)", () => {
  const added = text(JSON.stringify({ sheetId: 42 }), false);
  const runD7 = (deleted: ToolResult) =>
    runOneCase(d7SheetsTab, {
      runId: "run-0123456789",
      makeParts: partsWith({ "gws-mcp__sheets_add_tab": added, "gws-mcp__sheets_delete_tab": deleted }),
    });

  it("still passes, and records the cleanup as leaked with the tool's words", async () => {
    const out = await runD7(text("Error: the send guard refused this delete"));
    expect(out.status).toBe("pass");
    expect(out.cleanup).toBe("leaked");
    expect(out.evidence).toContainEqual(
      expect.stringMatching(/^cleanup failed for delete the created tab: .*sheets_delete_tab refused the cleanup: Error: the send guard refused this delete/)
    );
  });

  it("is clean when the tab was already gone, and says so", async () => {
    const out = await runD7(text('Error: No sheet named "smoke-x" in this spreadsheet. Existing tabs: "Sheet1".'));
    expect(out).toMatchObject({ status: "pass", cleanup: "clean" });
    expect(out.evidence).toContainEqual(expect.stringMatching(/already gone/));
  });

  it("is clean when the delete succeeded", async () => {
    const out = await runD7(text('Tab "smoke-x" deleted.', false));
    expect(out).toMatchObject({ status: "pass", cleanup: "clean" });
    expect(out.evidence.some((line) => /already gone|cleanup failed/.test(line))).toBe(false);
  });
});

describe("a real case whose cleanup tries two names (SH4)", () => {
  const ok = text("{}", false);
  const missingTab = (title: unknown) => text(`Error: No sheet named "${String(title)}" in this spreadsheet. Existing tabs: "Sheet1".`);
  let deletedTitles: string[] = [];
  const runSH4 = (deleteNew: ToolResult, deleteOld?: ToolResult) => {
    deletedTitles = [];
    return runOneCase(sh4SheetsRename, {
      runId: "run-0123456789",
      makeParts: partsWith({
        "gws-mcp__sheets_add_tab": ok,
        "gws-mcp__sheets_rename_tab": ok,
        "gws-mcp__sheets_read": (args) =>
          String(args.range).startsWith("rename-new-") ? ok : missingTab(String(args.range).split("!")[0]),
        "gws-mcp__sheets_delete_tab": (args) => {
          deletedTitles.push(String(args.title));
          return String(args.title).startsWith("rename-new-") ? deleteNew : (deleteOld ?? missingTab(args.title));
        },
      }),
    });
  };

  it("is clean when the renamed tab is deleted and the old name is already gone, and notes the old name", async () => {
    const out = await runSH4(text('Tab "rename-new-x" deleted.', false));
    expect(out).toMatchObject({ status: "pass", cleanup: "clean" });
    expect(out.evidence).toContainEqual(expect.stringMatching(/sheets_delete_tab.*already gone/));
  });

  it("is leaked, and still a pass, when deleting the renamed tab is refused", async () => {
    const out = await runSH4(text("Error: the send guard refused this delete"));
    expect(out.status).toBe("pass");
    expect(out.cleanup).toBe("leaked");
    expect(out.evidence).toContainEqual(expect.stringMatching(/sheets_delete_tab refused the cleanup: Error: the send guard refused/));
  });

  it("still tries the old name after the new one is refused, and reports both refusals", async () => {
    const out = await runSH4(
      text("Error: the send guard refused this delete"),
      text("Error: the send guard refused the second delete")
    );
    expect(deletedTitles).toHaveLength(2);
    expect(out.cleanup).toBe("leaked");
    const line = out.evidence.find((l) => l.startsWith("cleanup failed for remove the renamed tab")) ?? "";
    expect(line).toMatch(/refused this delete/);
    expect(line).toMatch(/refused the second delete/);
  });

  it("still tries the old name after the new one is refused, when the old one is already gone", async () => {
    const out = await runSH4(text("Error: the send guard refused this delete"));
    expect(deletedTitles).toHaveLength(2);
    expect(out.cleanup).toBe("leaked");
    expect(out.evidence).toContainEqual(expect.stringMatching(/sheets_delete_tab found the target already gone/));
  });
});

describe("a case that only wrote a RESIDUE line for a refused cleanup (DR9)", () => {
  const runDR9 = (trashed: ToolResult) =>
    runOneCase(dr9PdfUnreadable, {
      runId: "run-0123456789",
      makeParts: partsWith({
        "gws-mcp__drive_upload_file": text(JSON.stringify({ file: { id: "file-1" } }), false),
        "gws-mcp__drive_read_file": text("Error: unsupported type, use file_download_link"),
        "gws-mcp__drive_trash_file": trashed,
      }),
    });

  it("is leaked with the tool's words, whatever the body did", async () => {
    const out = await runDR9(text("Error: the send guard refused this trash"));
    expect(out.cleanup).toBe("leaked");
    expect(out.evidence).toContainEqual(expect.stringMatching(/drive_trash_file refused the cleanup: Error: the send guard refused this trash/));
  });

  it("is clean when the file is already gone, and says so", async () => {
    const out = await runDR9(
      text("Google Drive has no file or folder with the id file-1 in this Google account. It may have been deleted for good. (Google: 404 notFound, API error: {})")
    );
    expect(out.cleanup).toBe("clean");
    expect(out.evidence).toContainEqual(expect.stringMatching(/already gone/));
  });
});

describe("a trash of the run's own mail, as a case's cleanup", () => {
  const trashCase: TestCase = {
    id: "T1",
    title: "T1",
    covers: [],
    accounts: ["reader"],
    run: async (ctx) => {
      ctx.defer("trash the received message", async () => {
        await ctx.trashOwnMessage("m1", { as: "reader" });
      });
    },
  };
  const runWith = (trashOwnMessage: ContextParts["trashOwnMessage"]) =>
    runOneCase(trashCase, { runId: "run-0123456789", makeParts: partsWith({}, { trashOwnMessage }) });

  it("is leaked with the words when the trash fails", async () => {
    const out = await runWith(vi.fn().mockRejectedValue(new Error("trashOwnMessage: Gmail refused the trash: Error: quota")));
    expect(out).toMatchObject({ status: "pass", cleanup: "leaked" });
    expect(out.evidence).toContainEqual(expect.stringMatching(/cleanup failed for trash the received message: .*Gmail refused the trash: Error: quota/));
  });

  for (const [outcome, said] of [["already_gone", /already gone/], ["already_in_trash", /already in Trash/]] as const) {
    it(`is clean, with a note, when the message was ${outcome}`, async () => {
      const out = await runWith(vi.fn().mockResolvedValue(outcome));
      expect(out).toMatchObject({ status: "pass", cleanup: "clean" });
      expect(out.evidence).toContainEqual(expect.stringMatching(said));
    });
  }

  it("is clean with no note when the message was trashed", async () => {
    const out = await runWith(vi.fn().mockResolvedValue("trashed"));
    expect(out).toMatchObject({ status: "pass", cleanup: "clean" });
    expect(out.evidence).toEqual([]);
  });
});

describe("D12's reply sweep", () => {
  const stamp = "run-0123-D12";
  const json = (value: unknown) => text(JSON.stringify(value), false);
  const hits = json({ messages: [{ id: "reply1", labelIds: ["INBOX"] }, { id: "reply2", labelIds: ["INBOX"] }] });

  it("tries every reply when the first trash fails, and reports leaked with its words", async () => {
    const trashOwnMessage = vi.fn(async (id: string) => {
      if (id === "reply1") throw new Error("trashOwnMessage: Gmail refused the trash: Error: quota");
      return "trashed" as const;
    });
    const out = await runOneCase(d12ReplyThreads, {
      runId: "run-0123456789",
      makeParts: partsWith(
        {
          "gws-mcp__gmail_read": (args) =>
            args.message_id === "s1"
              ? json({ threadId: "t1" })
              : json({ threadId: "t1", subject: "Re: x", body: `Replying from the smoke suite. reply-${stamp}` }),
          "gws-mcp__gmail_reply": json({ id: "reply1" }),
          "gws-mcp__gmail_search": hits,
        },
        { trashOwnMessage, from: vi.fn().mockReturnValue({ runStamp: "run-0123", receivedId: "r1", sentId: "s1" }) }
      ),
    });
    expect(trashOwnMessage.mock.calls.map((c) => c[0])).toEqual(["reply1", "reply2"]);
    expect(out.cleanup).toBe("leaked");
    expect(out.evidence).toContainEqual(expect.stringMatching(/cleanup failed for trash any reply this case sent: .*Gmail refused the trash: Error: quota/));
  });
});

describe("a Jira cleanup that used to throw on any refusal (FD7)", () => {
  const runFD7 = (deleted: ToolResult) =>
    runOneCase(fd7ContentOntoJira, {
      runId: "run-0123456789",
      makeParts: partsWith(
        {
          "atlassian-mcp__jira_create_issue": text(JSON.stringify({ key: "SMK-1" }), false),
          "atlassian-mcp__jira_add_attachment": text("Error: the body stops here"),
          "atlassian-mcp__jira_delete_issue": deleted,
        },
        { fixture: vi.fn().mockReturnValue("SMK") }
      ),
    });

  it("is clean, with a note, when the issue is already deleted", async () => {
    const out = await runFD7(
      text('Error: Jira DELETE /issue/SMK-1?deleteSubtasks=false failed (404): {"errorMessages":["Issue does not exist or you do not have permission to see it."],"errors":{}}')
    );
    expect(out.cleanup).toBe("clean");
    expect(out.evidence).toContainEqual(expect.stringMatching(/jira_delete_issue found the target already gone/));
  });

  it("is leaked with the tool's words when the delete is refused", async () => {
    const out = await runFD7(text("Error: Jira DELETE /issue/SMK-1?deleteSubtasks=false failed (403): Forbidden"));
    expect(out.cleanup).toBe("leaked");
    expect(out.evidence).toContainEqual(expect.stringMatching(/jira_delete_issue refused the cleanup \(.*Jira UI\): Error: Jira DELETE .* failed \(403\): Forbidden/));
  });
});

