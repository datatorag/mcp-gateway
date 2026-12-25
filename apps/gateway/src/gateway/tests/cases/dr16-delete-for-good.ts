import type { TestCase } from "../types";
import { resultJson } from "../result-json";
import { contentFile } from "../content-file";
import { cleanupOk } from "../cleanup";
import { expectNotFoundAnswer } from "../not-found-answer";

type Upload = { file?: { id?: string | null; name?: string | null } };

/**
 * DR16 (Drive scenario): a file the case makes and moves to the Trash is
 * deleted for good by `drive_delete_trashed_file` under its own name. The
 * answer names the file and says deleted, and a later read from Drive cannot
 * find it: the answer that read gives is the not-found answer, which names
 * the id and the account.
 *
 * The file is made by the case, sent as a content reference into the
 * fixture folder under a name carrying the smoke prefix and the run stamp.
 * The runner's guard lets a delete for good reach only a file this run
 * created, known by the id its upload answered with. When the delete does
 * not go through, the cleanup leaves the file in the Trash.
 */
export const dr16DeleteForGood: TestCase = {
  id: "DR16",
  title: "a trashed file is deleted for good under its own name, and a later read cannot find it",
  covers: [
    "gws-mcp__drive_upload_file",
    "gws-mcp__drive_trash_file",
    "gws-mcp__drive_delete_trashed_file",
    "gws-mcp__drive_get_file",
  ],
  accounts: ["sender"],
  fixtures: ["folder"],
  timeoutMs: 120_000,
  run: async (ctx) => {
    const name = `[smoke] DR16 ${ctx.stamp}.png`;
    const receipt = resultJson<Upload>(
      "drive_upload_file",
      await ctx.call(
        "gws-mcp__drive_upload_file",
        {
          file: { type: "content", name, mime_type: "image/png", base64: contentFile().base64 },
          folder_id: ctx.fixture("folder"),
        },
        { as: "sender" }
      )
    );
    const file_id = receipt.file?.id;
    if (typeof file_id !== "string") throw new Error("drive_upload_file answered no file id");
    /** Where the file is, so the cleanup trashes it only while it exists and
     * is not yet in the Trash. */
    let state: "present" | "trashed" | "deleted" = "present";
    ctx.defer("trash the uploaded file unless it is trashed or deleted", async () => {
      if (state !== "present") return;
      cleanupOk(ctx, "gws-mcp__drive_trash_file", await ctx.call("gws-mcp__drive_trash_file", { file_id }, { as: "sender" }));
    });
    if (receipt.file?.name !== name) throw new Error("Drive stored the file under a name other than the one it was sent with");

    const moved = resultJson<{ trashed?: boolean }>(
      "drive_trash_file",
      await ctx.call("gws-mcp__drive_trash_file", { file_id }, { as: "sender" })
    );
    if (moved.trashed !== true) throw new Error("the trash call did not report the file as trashed");
    state = "trashed";

    const deleted = resultJson<{ id?: string; name?: string; deleted?: boolean; kind?: string }>(
      "drive_delete_trashed_file",
      await ctx.call("gws-mcp__drive_delete_trashed_file", { file_id, expected_name: name }, { as: "sender" })
    );
    ctx.evidence(
      `the delete answered the file's id ${deleted.id === file_id}, its name ${deleted.name === name}, deleted ${String(deleted.deleted)}`
    );
    if (deleted.id !== file_id) throw new Error("the delete's answer does not name the file that was asked for");
    if (deleted.name !== name) throw new Error("the delete's answer does not carry the file's name");
    if (deleted.deleted !== true) throw new Error("the delete's answer does not say the file was deleted");
    state = "deleted";
    if (deleted.kind !== "file") throw new Error("the delete's answer does not say that what it deleted was a file");

    // FROM A SECOND CALL, not from the delete's own answer.
    const after = await ctx.call("gws-mcp__drive_get_file", { file_id }, { as: "sender" });
    if (!after.isError) {
      state = "trashed";
      throw new Error("Drive still holds the file after a delete that answered deleted");
    }
    expectNotFoundAnswer(ctx, after, { opens: `Google Drive has no file or folder with the id ${file_id}`, next: "drive_search" });
  },
};
