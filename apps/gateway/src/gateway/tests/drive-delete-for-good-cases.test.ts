import { describe, expect, it, vi } from "vitest";
import { runOneCase, stampFor, type ContextParts } from "./runner";
import { dr14DeleteNeedsTrash } from "./cases/dr14-delete-needs-trash";
import { dr15DeleteNeedsName } from "./cases/dr15-delete-needs-name";
import { dr16DeleteForGood } from "./cases/dr16-delete-for-good";
import { dr17DeleteFolderForGood } from "./cases/dr17-delete-folder-for-good";
import type { TestCase, ToolResult } from "./types";

/**
 * DR14 to DR17 are the steps of `drive_delete_trashed_file`: a file that is
 * not in the Trash is refused, a wrong expected_name is refused, a trashed
 * file named rightly is deleted for good and then cannot be found, and a
 * trashed folder is deleted for good with the file in it, which cannot be
 * deleted by being named on its own while only its folder was trashed.
 * Driven through the runner with each tool's answer supplied, so nothing
 * here reaches Google. The ids are invented.
 */

const RUN_ID = "run-0123456789";
const FILE_ID = "1FakeRunFileIdFakeRunFileIdFake00";
const ADDRESS = "role@example.test";

const text = (words: string, isError = false): ToolResult => ({ content: [{ type: "text", text: words }], isError });
const json = (body: unknown) => text(JSON.stringify(body));

type Answer = ToolResult | ((args: Record<string, unknown>) => ToolResult);

/** A clock whose sleep costs no time, so a wait that never ends is over at once. */
function instantClock() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

function run(testCase: TestCase, answers: Record<string, Answer>) {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const makeParts = (): ContextParts => ({
    call: vi.fn(async (tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      const answer = answers[tool];
      if (!answer) throw new Error(`unexpected call ${tool}`);
      return typeof answer === "function" ? answer(args) : answer;
    }),
    rpc: vi.fn(),
    http: vi.fn(),
    fixture: vi.fn().mockReturnValue("fixture-folder-id"),
    address: vi.fn().mockReturnValue(ADDRESS),
    trashOwnMessage: vi.fn().mockResolvedValue("trashed"),
    from: vi.fn().mockReturnValue({}),
    share: vi.fn(),
    gateway: { registrySurface: vi.fn(), classify: vi.fn(), nonAdminView: vi.fn() },
  });
  return runOneCase(testCase, { runId: RUN_ID, makeParts, clock: instantClock() }).then((out) => ({ out, calls }));
}

/** The name each case gives its file: the smoke prefix and its own stamp. */
const nameFor = (id: string) => `[smoke] ${id} ${stampFor(RUN_ID, id)}.png`;

/** An upload that stores the file under the name it was sent with. */
const uploaded: Answer = (args) => json({ file: { id: FILE_ID, name: (args.file as { name: string }).name } });

const NOT_TRASHED = (name: string) =>
  text(`Error: drive_delete_trashed_file: ${JSON.stringify(name)} is not in the Trash, so nothing was deleted. drive_trash_file moves it to the Trash first.`, true);
const WRONG_NAME = (name: string, expected: unknown) =>
  text(
    `Error: drive_delete_trashed_file: expected_name does not match. The file with this id is named ${JSON.stringify(name)}, and expected_name was ${JSON.stringify(expected)}. Nothing was deleted.`,
    true
  );
const GONE = text(
  `Google Drive has no file or folder with the id ${FILE_ID} in ${ADDRESS}. It may have been deleted for good. drive_search finds a file's current id. list_connected_accounts names the connected accounts. (Google: 404 notFound, API error: {})`,
  true
);

const failures = (evidence: string[]) => evidence.filter((line) => /failed|threw/i.test(line));
const toolsCalled = (calls: Array<{ tool: string }>) => calls.map((c) => c.tool.replace("gws-mcp__", ""));

describe("DR14: a file that is not in the Trash", () => {
  const name = nameFor("DR14");
  const answers = (over: Record<string, Answer> = {}): Record<string, Answer> => ({
    "gws-mcp__drive_upload_file": uploaded,
    "gws-mcp__drive_delete_trashed_file": NOT_TRASHED(name),
    "gws-mcp__drive_get_file": json({ id: FILE_ID, name, trashed: false }),
    "gws-mcp__drive_trash_file": json({ id: FILE_ID, name, trashed: true }),
    ...over,
  });

  it("passes when the delete is refused naming drive_trash_file and Drive still holds the file, then trashes it", async () => {
    const { out, calls } = await run(dr14DeleteNeedsTrash, answers());
    expect(failures(out.evidence)).toEqual([]);
    expect(out).toMatchObject({ status: "pass", cleanup: "clean" });
    expect(toolsCalled(calls)).toEqual(["drive_upload_file", "drive_delete_trashed_file", "drive_get_file", "drive_trash_file"]);
    expect(calls[1].args).toEqual({ file_id: FILE_ID, expected_name: name });
  });

  it("fails when the delete went through", async () => {
    const { out } = await run(dr14DeleteNeedsTrash, answers({ "gws-mcp__drive_delete_trashed_file": json({ id: FILE_ID, name, deleted: true }) }));
    expect(out.status).toBe("fail");
    expect(out.evidence.join("\n")).toMatch(/a file that is not in the Trash was not refused/);
  });

  it("fails when the refusal does not say why, or does not name the tool that trashes", async () => {
    const vague = await run(dr14DeleteNeedsTrash, answers({ "gws-mcp__drive_delete_trashed_file": text("Error: refused.", true) }));
    expect(vague.out.status).toBe("fail");
  });

  it("fails when Drive no longer holds the file after the refusal", async () => {
    const { out } = await run(dr14DeleteNeedsTrash, answers({ "gws-mcp__drive_get_file": GONE }));
    expect(out.status).toBe("fail");
  });
});

describe("DR15: a wrong expected_name", () => {
  const name = nameFor("DR15");
  const answers = (over: Record<string, Answer> = {}): Record<string, Answer> => ({
    "gws-mcp__drive_upload_file": uploaded,
    "gws-mcp__drive_trash_file": json({ id: FILE_ID, name, trashed: true }),
    "gws-mcp__drive_delete_trashed_file": (args) => WRONG_NAME(name, args.expected_name),
    "gws-mcp__drive_get_file": json({ id: FILE_ID, name, trashed: true }),
    ...over,
  });

  it("passes when the delete is refused giving the file's real name and the file is still in the Trash", async () => {
    const { out, calls } = await run(dr15DeleteNeedsName, answers());
    expect(failures(out.evidence)).toEqual([]);
    expect(out).toMatchObject({ status: "pass", cleanup: "clean" });
    const sent = calls.find((c) => c.tool === "gws-mcp__drive_delete_trashed_file")!.args;
    expect(sent.file_id).toBe(FILE_ID);
    // A name that is not the file's, and still carries the run's label, so the runner's guard lets it reach the plugin.
    expect(sent.expected_name).not.toBe(name);
    expect(sent.expected_name).toContain("[smoke]");
    expect(sent.expected_name).toContain(stampFor(RUN_ID, "DR15"));
  });

  it("fails when the delete went through under the wrong name", async () => {
    const { out } = await run(dr15DeleteNeedsName, answers({ "gws-mcp__drive_delete_trashed_file": json({ id: FILE_ID, name, deleted: true }) }));
    expect(out.status).toBe("fail");
    expect(out.evidence.join("\n")).toMatch(/a wrong expected_name was not refused/);
  });

  it("fails when the refusal does not give the file's real name", async () => {
    const { out } = await run(dr15DeleteNeedsName, answers({ "gws-mcp__drive_delete_trashed_file": text("Error: expected_name does not match.", true) }));
    expect(out.status).toBe("fail");
  });

  it("fails when Drive no longer holds the file after the refusal", async () => {
    const { out } = await run(dr15DeleteNeedsName, answers({ "gws-mcp__drive_get_file": GONE }));
    expect(out.status).toBe("fail");
  });
});

describe("DR16: a trashed file, named rightly", () => {
  const name = nameFor("DR16");
  const answers = (over: Record<string, Answer> = {}): Record<string, Answer> => ({
    "gws-mcp__drive_upload_file": uploaded,
    "gws-mcp__drive_trash_file": json({ id: FILE_ID, name, trashed: true }),
    "gws-mcp__drive_delete_trashed_file": json({ id: FILE_ID, name, deleted: true, kind: "file" }),
    "gws-mcp__drive_get_file": GONE,
    ...over,
  });

  it("passes when the delete answers deleted and a later read cannot find the file, and trashes nothing afterwards", async () => {
    const { out, calls } = await run(dr16DeleteForGood, answers());
    expect(failures(out.evidence)).toEqual([]);
    expect(out).toMatchObject({ status: "pass", cleanup: "clean" });
    expect(toolsCalled(calls)).toEqual(["drive_upload_file", "drive_trash_file", "drive_delete_trashed_file", "drive_get_file"]);
    expect(calls[2].args).toEqual({ file_id: FILE_ID, expected_name: name });
  });

  it("fails when the delete answers deleted and Drive still holds the file", async () => {
    const { out } = await run(dr16DeleteForGood, answers({ "gws-mcp__drive_get_file": json({ id: FILE_ID, name, trashed: true }) }));
    expect(out.status).toBe("fail");
  });

  it("fails when the delete is refused, and leaves the file where it is, in the Trash", async () => {
    const { out, calls } = await run(dr16DeleteForGood, answers({ "gws-mcp__drive_delete_trashed_file": NOT_TRASHED(name) }));
    expect(out.status).toBe("fail");
    // Already trashed by the step itself, so the cleanup has nothing to do.
    expect(toolsCalled(calls)).toEqual(["drive_upload_file", "drive_trash_file", "drive_delete_trashed_file"]);
  });

  it("trashes the file in its cleanup when the step stops before its own trash", async () => {
    const { out, calls } = await run(
      dr16DeleteForGood,
      answers({ "gws-mcp__drive_upload_file": json({ file: { id: FILE_ID, name: "another name.png" } }) })
    );
    expect(out.status).toBe("fail");
    expect(toolsCalled(calls)).toEqual(["drive_upload_file", "drive_trash_file"]);
  });

  it("fails when the answer does not say deleted, or names another file", async () => {
    const other = await run(dr16DeleteForGood, answers({ "gws-mcp__drive_delete_trashed_file": json({ id: "another-id", name, deleted: true, kind: "file" }) }));
    expect(other.out.status).toBe("fail");
    const unsaid = await run(dr16DeleteForGood, answers({ "gws-mcp__drive_delete_trashed_file": json({ id: FILE_ID, name, kind: "file" }) }));
    expect(unsaid.out.status).toBe("fail");
    const asFolder = await run(
      dr16DeleteForGood,
      answers({ "gws-mcp__drive_delete_trashed_file": json({ id: FILE_ID, name, deleted: true, kind: "folder", folder_contents: "x" }) })
    );
    expect(asFolder.out.status).toBe("fail");
  });
});

describe("DR17: a trashed folder with a file in it", () => {
  const FOLDER_ID = "1FakeRunFolderIdFakeRunFolderId00";
  const stamp = stampFor(RUN_ID, "DR17");
  const folderName = `[smoke] DR17 folder ${stamp}`;
  const fileName = `[smoke] DR17 file ${stamp}.png`;
  const gone = (id: string) =>
    text(
      `Google Drive has no file or folder with the id ${id} in ${ADDRESS}. It may have been deleted for good. drive_search finds a file's current id. list_connected_accounts names the connected accounts. (Google: 404 notFound, API error: {})`,
      true
    );
  const ONLY_BECAUSE = text(
    `Error: drive_delete_trashed_file: ${JSON.stringify(fileName)} is in the Trash only because a folder it is in was trashed, so nothing was deleted. This tool deletes an item that was itself moved to the Trash: the folder that was trashed, or this item once it is trashed itself.`,
    true
  );
  const NOT_IN_TRASH = text(
    `Error: drive_delete_trashed_file: ${JSON.stringify(fileName)} is not in the Trash, so nothing was deleted. drive_trash_file moves it to the Trash first.`,
    true
  );
  const WENT_WITH =
    "Drive deletes with a folder every item in it that this account owns. An item in it that someone else owns is not deleted and stays with its owner. The contents were not listed or counted.";

  /** Drive as the four tools see it: a folder with one file in it, each
   * step changing what the next read answers. `fileReadsTrashedOn` is the
   * read of the file, counted from the folder's trash, on which the file
   * first reads as trashed: 1 when left out, and never when it is Infinity. */
  function world(
    over: {
      fileParents?: string[];
      deleteFile?: ToolResult;
      deleteFolder?: ToolResult;
      fileGoesWithFolder?: boolean;
      fileReadsTrashedOn?: number;
      deleteFileAnswers?: ToolResult[];
    } = {}
  ) {
    const state = { folder: "present" as "present" | "trashed" | "deleted", fileReadsSinceTrash: 0 };
    const answers: Record<string, Answer> = {
      "gws-mcp__drive_create_folder": (args) => json({ id: FOLDER_ID, name: args.name }),
      "gws-mcp__drive_upload_file": (args) => json({ file: { id: FILE_ID, name: (args.file as { name: string }).name } }),
      "gws-mcp__drive_trash_file": (args) => {
        if (args.file_id === FOLDER_ID) state.folder = "trashed";
        return json({ id: args.file_id, trashed: true });
      },
      "gws-mcp__drive_get_file": (args) => {
        if (args.file_id === FOLDER_ID) {
          return state.folder === "deleted" ? gone(FOLDER_ID) : json({ id: FOLDER_ID, name: folderName, trashed: state.folder === "trashed" });
        }
        if (state.folder === "deleted" && over.fileGoesWithFolder !== false) return gone(FILE_ID);
        if (state.folder !== "trashed") return json({ id: FILE_ID, name: fileName, parents: over.fileParents ?? [FOLDER_ID], trashed: false });
        state.fileReadsSinceTrash += 1;
        const trashed = state.fileReadsSinceTrash >= (over.fileReadsTrashedOn ?? 1);
        return json({ id: FILE_ID, name: fileName, parents: over.fileParents ?? [FOLDER_ID], trashed });
      },
      "gws-mcp__drive_delete_trashed_file": (args) => {
        if (args.file_id === FILE_ID) return over.deleteFileAnswers?.shift() ?? over.deleteFile ?? ONLY_BECAUSE;
        if (over.deleteFolder) return over.deleteFolder;
        state.folder = "deleted";
        return json({ id: FOLDER_ID, name: folderName, deleted: true, kind: "folder", folder_contents: WENT_WITH });
      },
    };
    return answers;
  }

  it("passes when the file alone is refused, the folder is deleted, and neither can be found afterwards", async () => {
    const { out, calls } = await run(dr17DeleteFolderForGood, world());
    expect(failures(out.evidence)).toEqual([]);
    expect(out).toMatchObject({ status: "pass", cleanup: "clean" });
    expect(toolsCalled(calls)).toEqual([
      "drive_create_folder",
      "drive_upload_file",
      "drive_get_file",
      "drive_trash_file",
      "drive_get_file",
      "drive_delete_trashed_file",
      "drive_delete_trashed_file",
      "drive_get_file",
      "drive_get_file",
    ]);
    expect(calls[0].args).toEqual({ name: folderName, parent_id: "fixture-folder-id" });
    expect((calls[1].args as { folder_id: string }).folder_id).toBe(FOLDER_ID);
    // The folder, by its own id, is what is trashed and what is deleted.
    expect(calls[3].args).toEqual({ file_id: FOLDER_ID });
    expect(calls[5].args).toEqual({ file_id: FILE_ID, expected_name: fileName });
    expect(calls[6].args).toEqual({ file_id: FOLDER_ID, expected_name: folderName });
  });

  it("waits for the file to read as trashed when Drive reports it only on a later read", async () => {
    const { out, calls } = await run(dr17DeleteFolderForGood, world({ fileReadsTrashedOn: 3 }));
    expect(failures(out.evidence)).toEqual([]);
    expect(out).toMatchObject({ status: "pass", cleanup: "clean" });
    // Three reads of the file between the folder's trash and the first delete.
    const tools = toolsCalled(calls);
    const trashAt = tools.indexOf("drive_trash_file");
    const deleteAt = tools.indexOf("drive_delete_trashed_file");
    expect(tools.slice(trashAt + 1, deleteAt)).toEqual(["drive_get_file", "drive_get_file", "drive_get_file"]);
    expect(out.evidence.join("\n")).toMatch(/the file first read: trashed false/);
    expect(out.evidence.join("\n")).toMatch(/read as trashed on read 3/);
  });

  it("fails, with nothing asked to be deleted, when the file never reads as trashed after its folder was", async () => {
    const { out, calls } = await run(dr17DeleteFolderForGood, world({ fileReadsTrashedOn: Infinity }));
    expect(out.status).toBe("fail");
    expect(out.evidence.join("\n")).toMatch(/the file inside the trashed folder to read as trashed, and it did not happen/);
    expect(toolsCalled(calls).filter((t) => t === "drive_delete_trashed_file")).toEqual([]);
    // The folder is already in the Trash with the file in it: nothing more is trashed.
    expect(calls.filter((c) => c.tool === "gws-mcp__drive_trash_file").map((c) => c.args.file_id)).toEqual([FOLDER_ID]);
  });

  it("asks again when the tool's own read of the file is from before the folder's trash showed on it", async () => {
    const { out, calls } = await run(dr17DeleteFolderForGood, world({ deleteFileAnswers: [NOT_IN_TRASH, NOT_IN_TRASH] }));
    expect(failures(out.evidence)).toEqual([]);
    expect(out).toMatchObject({ status: "pass", cleanup: "clean" });
    const deletes = calls.filter((c) => c.tool === "gws-mcp__drive_delete_trashed_file").map((c) => c.args.file_id);
    expect(deletes).toEqual([FILE_ID, FILE_ID, FILE_ID, FOLDER_ID]);
    expect(out.evidence.join("\n")).toMatch(/refused 3 times, the last as in the Trash only because its folder was trashed/);
  });

  it("fails when the file alone is only ever refused as not in the Trash, and the folder is not asked for", async () => {
    const { out, calls } = await run(dr17DeleteFolderForGood, world({ deleteFile: NOT_IN_TRASH }));
    expect(out.status).toBe("fail");
    expect(out.evidence.join("\n")).toMatch(/refused as in the Trash only because its folder was trashed, and it did not happen/);
    expect(calls.filter((c) => c.tool === "gws-mcp__drive_delete_trashed_file").map((c) => c.args.file_id)).not.toContain(FOLDER_ID);
  });

  it("fails at once when the file alone is refused in neither sentence, or with nothing said of what was deleted", async () => {
    const other = await run(dr17DeleteFolderForGood, world({ deleteFile: text("Error: drive_delete_trashed_file: refused, so nothing was deleted.", true) }));
    expect(other.out.status).toBe("fail");
    expect(other.out.evidence.join("\n")).toMatch(/does not say the file is in the Trash only because its folder was trashed/);
    expect(other.calls.filter((c) => c.tool === "gws-mcp__drive_delete_trashed_file")).toHaveLength(1);
    const silent = await run(dr17DeleteFolderForGood, world({ deleteFile: text("Error: drive_delete_trashed_file: is not in the Trash.", true) }));
    expect(silent.out.status).toBe("fail");
    expect(silent.out.evidence.join("\n")).toMatch(/does not say nothing was deleted/);
    expect(silent.calls.filter((c) => c.tool === "gws-mcp__drive_delete_trashed_file")).toHaveLength(1);
  });

  it("fails when the file did not land in the new folder, and trashes both", async () => {
    const { out, calls } = await run(dr17DeleteFolderForGood, world({ fileParents: ["somewhere-else"] }));
    expect(out.status).toBe("fail");
    expect(toolsCalled(calls).filter((t) => t === "drive_delete_trashed_file")).toEqual([]);
    expect(calls.filter((c) => c.tool === "gws-mcp__drive_trash_file").map((c) => c.args.file_id).sort()).toEqual([FILE_ID, FOLDER_ID].sort());
  });

  it("fails when the file inside the trashed folder is deleted by being named on its own", async () => {
    const { out } = await run(
      dr17DeleteFolderForGood,
      world({ deleteFile: json({ id: FILE_ID, name: fileName, deleted: true, kind: "file" }) })
    );
    expect(out.status).toBe("fail");
    expect(out.evidence.join("\n")).toMatch(/a file that is in the Trash only because its folder is was not refused/);
  });

  it("stops at the first delete of the file alone that is not refused: one call, the folder never asked for, and the answer on record", async () => {
    const answered = { id: FILE_ID, name: fileName, deleted: true, kind: "file" };
    // Not refused on the first call, and refused properly on any later one:
    // a case that asked again would pass.
    const { out, calls } = await run(dr17DeleteFolderForGood, world({ deleteFileAnswers: [json(answered)] }));
    expect(out.status).toBe("fail");
    const deletes = calls.filter((c) => c.tool === "gws-mcp__drive_delete_trashed_file");
    expect(deletes.map((c) => c.args)).toEqual([{ file_id: FILE_ID, expected_name: fileName }]);
    expect(out.evidence.join("\n")).toContain(`the delete of the file alone was not refused. The tool answered: ${JSON.stringify(answered)}`);
    // Nothing more is trashed: the folder is already in the Trash, and the
    // file is inside a folder that still exists, so each cleanup leaves it.
    expect(calls.filter((c) => c.tool === "gws-mcp__drive_trash_file").map((c) => c.args.file_id)).toEqual([FOLDER_ID]);
  });

  it("fails when the folder's answer does not say it was a folder, or says nothing of what went with it", async () => {
    const asFile = await run(dr17DeleteFolderForGood, world({ deleteFolder: json({ id: FOLDER_ID, name: folderName, deleted: true, kind: "file" }) }));
    expect(asFile.out.status).toBe("fail");
    const silent = await run(dr17DeleteFolderForGood, world({ deleteFolder: json({ id: FOLDER_ID, name: folderName, deleted: true, kind: "folder" }) }));
    expect(silent.out.status).toBe("fail");
  });

  it("fails when the file the account owns is still there after its folder was deleted", async () => {
    const { out } = await run(dr17DeleteFolderForGood, world({ fileGoesWithFolder: false }));
    expect(out.status).toBe("fail");
    expect(out.evidence.join("\n")).toMatch(/the file in the deleted folder to be gone/);
  });
});
