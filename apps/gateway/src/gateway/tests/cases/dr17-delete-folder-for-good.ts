import type { TestCase } from "../types";
import { resultJson, resultText } from "../result-json";
import { contentFile } from "../content-file";
import { cleanupOk } from "../cleanup";
import { expectNotFoundAnswer } from "../not-found-answer";

type Upload = { file?: { id?: string | null; name?: string | null } };
type Details = { id?: string; parents?: string[]; trashed?: boolean };

/**
 * DR17 (Drive scenario): a folder the case makes, with a file in it, is
 * moved to the Trash and deleted for good by `drive_delete_trashed_file`
 * under its own name. The answer says it was a folder and what went with
 * it, and afterwards neither the folder nor the file can be found.
 *
 * Between the trash and the delete it names the FILE on its own. The file
 * is in the Trash only because its folder is, and the tool deletes an item
 * that was itself trashed, so that call is refused with nothing deleted.
 * This is also the one place a run sees what Drive reports for an item
 * inside a trashed folder.
 *
 * The file is the account's own, so it goes with the folder: Drive deletes
 * with a folder the items in it that the account owns. Drive's guide says a
 * delete of several items may take time to show, so the file's absence is
 * polled for, not read once.
 *
 * Both are made by the case in the fixture folder, under names carrying the
 * smoke prefix and the run stamp. The runner's guard lets a delete for good
 * reach only an item this run created, known by the id its create answered
 * with. When the folder is not deleted, the cleanup leaves it in the Trash.
 */
export const dr17DeleteFolderForGood: TestCase = {
  id: "DR17",
  title: "a trashed folder is deleted for good under its own name with the file in it, and the file alone is refused",
  covers: [
    "gws-mcp__drive_create_folder",
    "gws-mcp__drive_upload_file",
    "gws-mcp__drive_get_file",
    "gws-mcp__drive_trash_file",
    "gws-mcp__drive_delete_trashed_file",
  ],
  accounts: ["sender"],
  fixtures: ["folder"],
  timeoutMs: 180_000,
  run: async (ctx) => {
    const folderName = `[smoke] DR17 folder ${ctx.stamp}`;
    const fileName = `[smoke] DR17 file ${ctx.stamp}.png`;

    const folder_id = resultJson<{ id?: string }>(
      "drive_create_folder",
      await ctx.call("gws-mcp__drive_create_folder", { name: folderName, parent_id: ctx.fixture("folder") }, { as: "sender" })
    ).id;
    if (typeof folder_id !== "string") throw new Error("drive_create_folder answered no folder id");
    /** Where the folder is, so the cleanup trashes it only while it exists
     * and is not yet in the Trash. */
    let folder: "present" | "trashed" | "deleted" = "present";
    ctx.defer("trash the folder unless it is trashed or deleted", async () => {
      if (folder !== "present") return;
      cleanupOk(ctx, "gws-mcp__drive_trash_file", await ctx.call("gws-mcp__drive_trash_file", { file_id: folder_id }, { as: "sender" }));
    });

    const receipt = resultJson<Upload>(
      "drive_upload_file",
      await ctx.call(
        "gws-mcp__drive_upload_file",
        {
          file: { type: "content", name: fileName, mime_type: "image/png", base64: contentFile().base64 },
          folder_id,
        },
        { as: "sender" }
      )
    );
    const file_id = receipt.file?.id;
    if (typeof file_id !== "string") throw new Error("drive_upload_file answered no file id");
    /** The file is covered by the folder's cleanup only while it is inside
     * the folder and the folder still exists. */
    let fileInside = false;
    let fileGone = false;
    ctx.defer("trash the file if it is outside the folder, or outlived it", async () => {
      if (fileGone || (fileInside && folder !== "deleted")) return;
      cleanupOk(ctx, "gws-mcp__drive_trash_file", await ctx.call("gws-mcp__drive_trash_file", { file_id }, { as: "sender" }));
    });
    if (receipt.file?.name !== fileName) throw new Error("Drive stored the file under a name other than the one it was sent with");

    // INSIDE THE NEW FOLDER, and nowhere else: Drive puts a file with an
    // unusable parent in My Drive, where the folder's delete would not reach it.
    const placed = resultJson<Details>("drive_get_file", await ctx.call("gws-mcp__drive_get_file", { file_id }, { as: "sender" }));
    const parents = placed.parents ?? [];
    if (parents.length !== 1 || parents[0] !== folder_id) throw new Error("the file is not inside the folder this step made, and only there");
    fileInside = true;

    const moved = resultJson<{ trashed?: boolean }>(
      "drive_trash_file",
      await ctx.call("gws-mcp__drive_trash_file", { file_id: folder_id }, { as: "sender" })
    );
    if (moved.trashed !== true) throw new Error("the trash call did not report the folder as trashed");
    folder = "trashed";

    const inside = resultJson<Details>("drive_get_file", await ctx.call("gws-mcp__drive_get_file", { file_id }, { as: "sender" }));
    ctx.evidence(`after its folder was trashed, the file reads trashed ${String(inside.trashed)}`);
    if (inside.trashed !== true) throw new Error("the file does not read as trashed after its folder was trashed");

    // THE FILE, NAMED ON ITS OWN. Only its folder was trashed.
    const alone = await ctx.call("gws-mcp__drive_delete_trashed_file", { file_id, expected_name: fileName }, { as: "sender" });
    const said = resultText(alone);
    ctx.evidence(
      `the delete of the file alone: isError ${alone.isError === true}, says it is there only because its folder was trashed ${said.includes("only because a folder it is in was trashed")}`
    );
    if (alone.isError !== true) {
      fileGone = true;
      throw new Error("the delete of a file that is in the Trash only because its folder is was not refused");
    }
    if (!said.includes("only because a folder it is in was trashed")) {
      throw new Error("the refusal does not say the file is in the Trash only because its folder was trashed");
    }
    if (!said.includes("nothing was deleted")) throw new Error("the refusal does not say nothing was deleted");

    const deleted = resultJson<{ id?: string; name?: string; deleted?: boolean; kind?: string; folder_contents?: string }>(
      "drive_delete_trashed_file",
      await ctx.call("gws-mcp__drive_delete_trashed_file", { file_id: folder_id, expected_name: folderName }, { as: "sender" })
    );
    ctx.evidence(
      `the delete answered the folder's id ${deleted.id === folder_id}, its name ${deleted.name === folderName}, deleted ${String(deleted.deleted)}, kind ${String(deleted.kind)}`
    );
    if (deleted.id !== folder_id) throw new Error("the delete's answer does not name the folder that was asked for");
    if (deleted.name !== folderName) throw new Error("the delete's answer does not carry the folder's name");
    if (deleted.deleted !== true) throw new Error("the delete's answer does not say the folder was deleted");
    folder = "deleted";
    if (deleted.kind !== "folder") throw new Error("the delete's answer does not say that what it deleted was a folder");
    if (typeof deleted.folder_contents !== "string" || !deleted.folder_contents.includes("this account owns")) {
      throw new Error("the delete's answer does not say what Drive deletes with a folder");
    }

    // FROM LATER CALLS, not from the delete's own answer.
    const folderAfter = await ctx.call("gws-mcp__drive_get_file", { file_id: folder_id }, { as: "sender" });
    if (!folderAfter.isError) {
      folder = "trashed";
      throw new Error("Drive still holds the folder after a delete that answered deleted");
    }
    expectNotFoundAnswer(ctx, folderAfter, { opens: `Google Drive has no file or folder with the id ${folder_id}`, next: "drive_search" });

    const fileAfter = await ctx.until(
      "the file in the deleted folder to be gone",
      async () => {
        const read = await ctx.call("gws-mcp__drive_get_file", { file_id }, { as: "sender" });
        return read.isError ? read : undefined;
      },
      { everyMs: 3_000, forMs: 60_000 }
    );
    fileGone = true;
    expectNotFoundAnswer(ctx, fileAfter, { opens: `Google Drive has no file or folder with the id ${file_id}`, next: "drive_search" });
    ctx.evidence("neither the folder nor the file in it can be found after the folder was deleted for good");
  },
};
