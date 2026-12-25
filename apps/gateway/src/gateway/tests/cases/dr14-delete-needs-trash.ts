import type { TestCase } from "../types";
import { resultJson, resultText } from "../result-json";
import { contentFile } from "../content-file";
import { meteringOf } from "../metering";
import { cleanupOk } from "../cleanup";

type Upload = { file?: { id?: string | null; name?: string | null } };

/**
 * DR14 (Drive scenario): `drive_delete_trashed_file` on a file that is NOT
 * in the Trash deletes nothing. The call is refused, the refusal says the
 * file is not in the Trash and names `drive_trash_file`, and a later read
 * from Drive still finds the file, not trashed.
 *
 * The file is made by the case, sent as a content reference into the
 * fixture folder under a name carrying the smoke prefix and the run stamp,
 * and moved to the Trash at the end. The runner's guard lets a delete for
 * good reach only a file this run created, so the refusal read here is the
 * plugin's own, made from what Drive reported.
 *
 * How the refusal is recorded is written to the evidence and not asserted.
 */
export const dr14DeleteNeedsTrash: TestCase = {
  id: "DR14",
  title: "a file that is not in the Trash is not deleted for good, and the refusal names the tool that trashes it",
  covers: [
    "gws-mcp__drive_upload_file",
    "gws-mcp__drive_delete_trashed_file",
    "gws-mcp__drive_get_file",
    "gws-mcp__drive_trash_file",
  ],
  accounts: ["sender"],
  fixtures: ["folder"],
  timeoutMs: 120_000,
  run: async (ctx) => {
    const name = `[smoke] DR14 ${ctx.stamp}.png`;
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
    ctx.defer("trash the uploaded file", async () => {
      cleanupOk(ctx, "gws-mcp__drive_trash_file", await ctx.call("gws-mcp__drive_trash_file", { file_id }, { as: "sender" }));
    });
    if (receipt.file?.name !== name) throw new Error("Drive stored the file under a name other than the one it was sent with");

    const refused = await ctx.call("gws-mcp__drive_delete_trashed_file", { file_id, expected_name: name }, { as: "sender" });
    const said = resultText(refused);
    const metering = meteringOf("gws-mcp__drive_delete_trashed_file", refused);
    ctx.evidence(
      `the delete of a file that is not in the Trash: isError ${refused.isError === true}, says it is not in the Trash ${said.includes("is not in the Trash")}, ` +
        `names drive_trash_file ${said.includes("drive_trash_file")}, recorded as ${metering.status}, metered ${metering.meter}`
    );
    if (refused.isError !== true) throw new Error("the delete of a file that is not in the Trash was not refused");
    if (!said.includes("is not in the Trash")) throw new Error("the refusal does not say the file is not in the Trash");
    if (!said.includes("nothing was deleted")) throw new Error("the refusal does not say nothing was deleted");
    if (!said.includes("drive_trash_file")) throw new Error("the refusal does not name drive_trash_file, the tool that moves a file to the Trash");

    // FROM A SECOND CALL, not from the refusal's own words.
    const after = resultJson<{ id?: string; trashed?: boolean }>(
      "drive_get_file",
      await ctx.call("gws-mcp__drive_get_file", { file_id }, { as: "sender" })
    );
    if (after.id !== file_id) throw new Error("a later read does not return the file the delete was refused for");
    if (after.trashed === true) throw new Error("the file reads back as trashed, and this step never trashed it");
    ctx.evidence("Drive still holds the file, not trashed, after the refused delete");
  },
};
